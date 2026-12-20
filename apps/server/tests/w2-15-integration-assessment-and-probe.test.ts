import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentCapabilityGrantSchema, agentClientSchema } from '@clinmesh/contracts/agent'
import { sessionContextResponseSchema } from '@clinmesh/contracts/his'
import {
  confirmIntegrationAssessmentResponseSchema,
  integrationAssessmentStateResponseSchema,
  probeIntegrationEndpointResponseSchema,
  proposeIntegrationAssessmentResponseSchema,
} from '@clinmesh/contracts/integration-assessment'
import { createDefaultDeploymentPolicy } from '@clinmesh/contracts/runtime-assembly'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuditQuery,
  DEPLOYMENT_POLICY_ERROR_CODE,
  DeploymentPolicyService,
  canonicalStateHash,
  createPrivateHostAllowlistMatcher,
  isAlwaysForbiddenIp,
  isHospitalIntranetUrl,
  isRfc1918OrUlaPrivateIp,
  parseIntegrationProbeEndpointsEnv,
} from '../src/kernel/index.ts'
import { IntegrationAssessmentStore } from '../src/modules/data-governance/infra/integration-assessment-store.ts'
import { IntegrationEndpointProber } from '../src/modules/data-governance/infra/integration-endpoint-prober.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'synthetic-w2-15-password'
const MASTER_KEY = 'clinmesh-w2-15-master-key-at-least-32-chars-01'

interface RecordedStubRequest {
  readonly method: string
  readonly url: string
  readonly body: string
}

interface ControlledStubServer {
  readonly baseUrl: string
  readonly port: number
  readonly requests: RecordedStubRequest[]
  close(): Promise<void>
}

const tempDirs: string[] = []
const openServers: ControlledStubServer[] = []
const openRuntimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startControlledStubServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<ControlledStubServer> {
  const requests: RecordedStubRequest[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      requests.push({
        method: req.method ?? 'UNKNOWN',
        url: req.url ?? '/',
        body,
      })
      handler(req, res, body)
    })
  })
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady)
    server.listen(0, '127.0.0.1', () => resolveReady())
  })
  const address = server.address() as AddressInfo
  const handle: ControlledStubServer = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    close: () => new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
    }),
  }
  openServers.push(handle)
  return handle
}

async function signIn(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  email: string,
): Promise<string> {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({ email, password: TEST_PASSWORD }),
  })
  expect(response.status).toBe(200)
  const setCookie = response.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';')[0]!
}

async function createAgentGrantToken(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  adminCookie: string,
  input: {
    readonly operationIds: readonly string[]
    readonly purpose?: 'assist' | 'evaluation'
  },
): Promise<string> {
  const ctxRes = await app.request('/api/auth/context', {
    headers: { cookie: adminCookie },
  })
  expect(ctxRes.status).toBe(200)
  const ctx = sessionContextResponseSchema.parse(await ctxRes.json())
  const adminRoleId = ctx.actor.practitionerRoleId
  expect(adminRoleId).toBeTruthy()

  const clientRes = await app.request('/api/agent/v1/clients', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: adminCookie,
      'idempotency-key': `agent-client-${Math.random().toString(16).slice(2)}`,
      origin: ORIGIN,
    },
    body: JSON.stringify({ name: 'Integration Assessment Agent' }),
  })
  expect(clientRes.status).toBe(200)
  const client = agentClientSchema.parse(await clientRes.json())

  const grantRes = await app.request('/api/agent/v1/grants', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: adminCookie,
      'idempotency-key': `agent-grant-${Math.random().toString(16).slice(2)}`,
      origin: ORIGIN,
    },
    body: JSON.stringify({
      agentClientId: client.agentClientId,
      operationIds: [...input.operationIds],
      practitionerRoleId: adminRoleId,
      purpose: input.purpose ?? 'assist',
      ttlSeconds: 3600,
    }),
  })
  expect(grantRes.status).toBe(200)
  const grant = agentCapabilityGrantSchema.parse(await grantRes.json())
  expect(grant.token).toBeTruthy()
  return grant.token!
}

afterEach(async () => {
  while (openRuntimes.length > 0) {
    await openRuntimes.pop()!.close()
  }
  while (openServers.length > 0) {
    await openServers.pop()!.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('W2-15 hospital integration assessment checklist and guarded read-only endpoint probe', () => {
  it('completes agent propose -> admin incremental propose -> admin confirm with audit, while isolating confirmed snapshots and blocking non-admins or agent confirms', async () => {
    const dir = makeTempDir('clinmesh-w2-15-lifecycle-')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-32-bytes-minimum-w215-01',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w215-01',
      credentialMasterKey: MASTER_KEY,
      databasePath: join(dir, 'clinmesh.sqlite'),
      databaseSynchronous: 'NORMAL',
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    })
    openRuntimes.push(runtime)

    const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local')

    // Non-administrator role is rejected on all integration assessment endpoints
    const doctorRead = await runtime.app.request('/api/his/v1/admin/integration-assessment', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorRead.status).toBe(403)
    expect((await doctorRead.json() as { error: { code: string } }).error.code).toBe('ROLE_NOT_ALLOWED')

    // Initial GET returns empty draft & confirmed state
    const initialGet = await runtime.app.request('/api/his/v1/admin/integration-assessment', {
      headers: { cookie: adminCookie },
    })
    expect(initialGet.status).toBe(200)
    const initialState = integrationAssessmentStateResponseSchema.parse(await initialGet.json())
    expect(initialState.draft).toBeNull()
    expect(initialState.confirmed).toBeNull()
    expect(initialState.hasUnconfirmedDraftChanges).toBe(false)

    // Assist agent proposes initial checklist draft (mode: 'propose')
    const assistToken = await createAgentGrantToken(runtime.app, adminCookie, {
      operationIds: ['admin.integration-assessment.read', 'admin.integration-assessment.propose'],
      purpose: 'assist',
    })
    const agentProposeKey = 'w2-15-agent-propose-001'
    const agentProposeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${assistToken}`,
        'content-type': 'application/json',
        'idempotency-key': agentProposeKey,
      },
      body: JSON.stringify({
        hospitalId: 'hosp-pilot-cardio',
        hospitalNameZh: '合成试点心内科医院',
        pilotScope: 'P-01',
        clockSync: {
          ntpSynced: true,
          ntpSource: 'ntp.hosp.internal',
          maxClockSkewSeconds: 1.5,
          meetsLaunchSkewBudget: true,
        },
        launchSignature: {
          mode: 'asymmetric',
          algorithm: 'RS256',
          jwksOrPublicKeyDelivery: 'jwks-url',
          supportsKidRotation: true,
          embedMode: 'new-tab',
        },
        protocolAdaptationOverview: {
          hospitalIntegrationEngineAvailable: true,
          engineVendorOrType: '院内集成平台 ESB',
          requiresPeripheralAdapter: true,
        },
        ports: [
          {
            portKey: 'diagnostic-report-feed',
            accessLevel: 'L1',
            counterpartySystem: '院内 LIS / PACS 集成引擎',
            supportsIdBackfill: 'yes',
            expectedLatencyMs: 1500,
            expectedPeakLoad: { requestsPerMinute: 120, dailyVolume: 25000 },
            protocolAdaptation: {
              required: true,
              sourceProtocols: ['hl7-v2', 'fhir-r4'],
              adapterPlacement: 'hospital-integration-engine',
            },
          },
          {
            portKey: 'staff-identity',
            accessLevel: 'L2',
            counterpartySystem: '院内单点登录网关',
            supportsIdBackfill: 'not-applicable',
            expectedLatencyMs: 200,
            expectedPeakLoad: { requestsPerMinute: 60, dailyVolume: 4000 },
            protocolAdaptation: {
              required: false,
              sourceProtocols: ['rest-json'],
              adapterPlacement: 'none',
            },
          },
        ],
        proposalNoteZh: '智能体依据院方接口说明书初稿整理',
      }),
    })
    expect(agentProposeResp.status).toBe(200)
    const proposed = proposeIntegrationAssessmentResponseSchema.parse(await agentProposeResp.json())
    expect(proposed.data.draft.draftRevision).toBe(1)
    expect(proposed.data.draft.proposedByActorKind).toBe('agent')
    expect(proposed.data.draft.sourceKind).toBe('agent-proposal')
    expect(proposed.data.draft.checklist.ports).toHaveLength(11)
    expect(proposed.data.confirmed).toBeNull()
    expect(proposed.data.hasUnconfirmedDraftChanges).toBe(true)
    expect(proposed.auditId).toBeTruthy()

    // Agent cannot confirm (assist grant rejected by gateway; evaluation grant issuance itself is blocked by HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS)
    const agentConfirmAttempt = await runtime.app.request('/api/his/v1/admin/integration-assessment/actions/confirm', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${assistToken}`,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-agent-confirm-denied',
      },
      body: JSON.stringify({ expectedDraftRevision: 1 }),
    })
    expect(agentConfirmAttempt.status).toBe(403)
    expect((await agentConfirmAttempt.json() as { error: { code: string } }).error.code).toBe('OPERATION_NOT_ALLOWED')

    // Issuing ANY Agent Grant (including sandbox evaluation) for admin.integration-assessment.confirm MUST be rejected with 403 OPERATION_IDENTITY_NOT_ALLOWED
    const adminCtx = sessionContextResponseSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: adminCookie } })).json(),
    )
    const evalClientRes = await runtime.app.request('/api/agent/v1/clients', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': `w2-15-eval-client-${Math.random().toString(36).slice(2)}`,
      },
      body: JSON.stringify({ name: 'w2-15-eval-deny-client' }),
    })
    expect(evalClientRes.status).toBe(200)
    const evalClient = agentClientSchema.parse(await evalClientRes.json())
    const deniedEvalGrantRes = await runtime.app.request('/api/agent/v1/grants', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': `w2-15-eval-grant-deny-${Math.random().toString(36).slice(2)}`,
      },
      body: JSON.stringify({
        agentClientId: evalClient.agentClientId,
        operationIds: ['admin.integration-assessment.confirm'],
        practitionerRoleId: adminCtx.actor.practitionerRoleId,
        purpose: 'evaluation',
        ttlSeconds: 3600,
      }),
    })
    expect(deniedEvalGrantRes.status).toBe(403)
    expect((await deniedEvalGrantRes.json() as { error: { code: string } }).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')

    // Even with a valid sandbox evaluation grant on propose/read, HTTP confirm is blocked (403) and direct service guard also rejects agent actor
    const evalReadToken = await createAgentGrantToken(runtime.app, adminCookie, {
      operationIds: ['admin.integration-assessment.read', 'admin.integration-assessment.propose'],
      purpose: 'evaluation',
    })
    const evalConfirmAttempt = await runtime.app.request('/api/his/v1/admin/integration-assessment/actions/confirm', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${evalReadToken}`,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-eval-confirm-denied',
      },
      body: JSON.stringify({ expectedDraftRevision: 1 }),
    })
    expect(evalConfirmAttempt.status).toBe(403)
    expect((await evalConfirmAttempt.json() as { error: { code: string } }).error.code).toBe('OPERATION_NOT_ALLOWED')
    const adminSession = await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))
    expect(() => runtime.dataGovernance.confirmIntegrationAssessment(
      {
        ...adminSession.actor,
        actorKind: 'agent',
        agentGrantId: 'grant-synthetic-agent',
      },
      { expectedDraftRevision: 1 },
      'w2-15-direct-agent-confirm-denied',
    )).toThrow(/human administrators/i)

    // Human administrator updates draft incrementally (revision 2)
    const adminProposeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/proposals', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-admin-propose-002',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedDraftRevision: 1,
        ports: [
          {
            portKey: 'medication-list',
            accessLevel: 'L1',
            counterpartySystem: '院内合理用药/HIS 在用药查询',
            supportsIdBackfill: 'not-applicable',
            expectedLatencyMs: 400,
          },
        ],
        proposalNoteZh: '信息科补充在用药清单评估',
      }),
    })
    expect(adminProposeResp.status).toBe(200)
    const draftV2 = proposeIntegrationAssessmentResponseSchema.parse(await adminProposeResp.json())
    expect(draftV2.data.draft.draftRevision).toBe(2)
    expect(draftV2.data.draft.proposedByActorKind).toBe('human')
    expect(draftV2.data.draft.sourceKind).toBe('manual')
    // Previous agent port edits are preserved
    expect(
      draftV2.data.draft.checklist.ports.find(port => port.portKey === 'diagnostic-report-feed')?.accessLevel,
    ).toBe('L1')
    expect(
      draftV2.data.draft.checklist.ports.find(port => port.portKey === 'medication-list')?.accessLevel,
    ).toBe('L1')

    // Confirm with stale revision returns 409 conflict
    const staleConfirmResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/actions/confirm', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-confirm-stale-001',
        origin: ORIGIN,
      },
      body: JSON.stringify({ expectedDraftRevision: 1 }),
    })
    expect(staleConfirmResp.status).toBe(409)
    expect((await staleConfirmResp.json() as { error: { code: string } }).error.code).toBe('INTEGRATION_ASSESSMENT_DRAFT_CONFLICT')

    // Human administrator confirms draft revision 2 with idempotency & audit
    const confirmKey = 'w2-15-confirm-ok-001'
    const confirmResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/actions/confirm', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': confirmKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedDraftRevision: 2,
        confirmationNoteZh: '试点前评估清单确认生效',
      }),
    })
    expect(confirmResp.status).toBe(200)
    const confirmed = confirmIntegrationAssessmentResponseSchema.parse(await confirmResp.json())
    expect(confirmed.data.confirmed.confirmedVersion).toBe(1)
    expect(confirmed.data.confirmed.basedOnDraftRevision).toBe(2)
    expect(confirmed.data.confirmed.checklist.hospitalId).toBe('hosp-pilot-cardio')
    expect(confirmed.data.hasUnconfirmedDraftChanges).toBe(false)

    // Idempotent replay returns exact same receipt without incrementing confirmedVersion
    const confirmReplayResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/actions/confirm', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': confirmKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedDraftRevision: 2,
        confirmationNoteZh: '试点前评估清单确认生效',
      }),
    })
    expect(confirmReplayResp.status).toBe(200)
    expect(await confirmReplayResp.json()).toEqual(confirmed)

    // Audit records exist for both propose and confirm
    const auditEntries = new AuditQuery(runtime.database).list({ workspaceId: 'workspace-demo', epoch: 'epoch-1' })
    expect(auditEntries.some(entry => entry.operation === 'admin.integration-assessment.propose')).toBe(true)
    expect(auditEntries.some(entry => entry.operation === 'admin.integration-assessment.confirm')).toBe(true)

    // Subsequent agent propose creates draft revision 3 without mutating confirmed snapshot
    const agentFollowupResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${assistToken}`,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-agent-propose-003',
      },
      body: JSON.stringify({
        expectedDraftRevision: 2,
        ports: [{ portKey: 'external-clinical-write', accessLevel: 'L3' }],
      }),
    })
    expect(agentFollowupResp.status).toBe(200)
    const draftV3 = proposeIntegrationAssessmentResponseSchema.parse(await agentFollowupResp.json())
    expect(draftV3.data.draft.draftRevision).toBe(3)
    expect(draftV3.data.hasUnconfirmedDraftChanges).toBe(true)
    expect(draftV3.data.confirmed?.confirmedVersion).toBe(1)
    expect(
      draftV3.data.confirmed?.checklist.ports.find(port => port.portKey === 'external-clinical-write')?.accessLevel,
    ).toBe('L0.5')
    expect(existsSync(join(dir, 'integration-assessment.json'))).toBe(true)
  })

  it('executes strictly read-only GET/HEAD probes against allowlisted local stubs, strips secrets/bodies, rejects unregistered endpoints, disallowed redirects, write methods, and closed deployment policies', async () => {
    const dir = makeTempDir('clinmesh-w2-15-probe-')
    const secretBodyMarker = 'sk-top-secret-body-must-never-leak-998877'
    const secretCookieMarker = 'session=super-secret-cookie-value'

    // 1. Unregistered local server (must NEVER receive a single request!)
    const unregisteredStub = await startControlledStubServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ secret: 'unregistered-target-reached' }))
    })

    // 2. Secondary allowlisted stub (valid redirect destination)
    const secondaryAllowlistedStub = await startControlledStubServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/fhir+json; fhirVersion=5.0',
        allow: 'GET, HEAD',
        etag: '"v2"',
        date: new Date('2026-12-08T10:00:02.000Z').toUTCString(),
      })
      res.end(JSON.stringify({ resourceType: 'CapabilityStatement', secret: secretBodyMarker }))
    })

    // 3. Primary allowlisted stub (supports /metadata, /redirect-ok, /redirect-escape, /redirect-metadata)
    const primaryStub = await startControlledStubServer((req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0]!
      if (reqPath === '/fhir/redirect-escape') {
        res.writeHead(302, { location: `${unregisteredStub.baseUrl}/secret` })
        res.end()
        return
      }
      if (reqPath === '/fhir/redirect-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
        res.end()
        return
      }
      if (reqPath === '/fhir/redirect-ok') {
        res.writeHead(302, { location: `${secondaryAllowlistedStub.baseUrl}/fhir/metadata` })
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/fhir+json; fhirVersion=5.0',
        'set-cookie': secretCookieMarker,
        'x-api-key': 'should-never-be-captured',
        allow: 'GET, HEAD',
        server: 'Hospital-GW/2.4',
        date: new Date('2026-12-08T10:00:01.000Z').toUTCString(),
        'cache-control': 'no-cache',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      res.end(JSON.stringify({ ok: true, secret: secretBodyMarker }))
    })

    // 4. Policy-gated stub (simulates external egress endpoint governed by deploymentPolicy.remoteDistribution)
    const gatedStub = await startControlledStubServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-32-bytes-minimum-w215-02',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w215-02',
      credentialMasterKey: MASTER_KEY,
      databasePath: join(dir, 'clinmesh.sqlite'),
      databaseSynchronous: 'NORMAL',
      demoPassword: TEST_PASSWORD,
      // Start with live-like closed external egress policy (remoteDistribution=false, externalLlm=false)
      deploymentPolicy: {
        ...createDefaultDeploymentPolicy('live', { isDevelopmentMode: false }),
        externalAgentGrants: true,
      },
      integrationProbeEndpoints: [
        { endpointId: 'his-fhir', baseUrl: `${primaryStub.baseUrl}/fhir` },
        { endpointId: 'his-fhir-backup', baseUrl: `${secondaryAllowlistedStub.baseUrl}/fhir` },
        { endpointId: 'regional-hie', baseUrl: 'https://external-hie.example/fhir' },
        {
          endpointId: 'remote-gated-stub',
          baseUrl: `${gatedStub.baseUrl}/api`,
          requiredPolicyKey: 'remote-distribution',
        },
      ],
      onPremLlmEndpoints: [
        'https://external-llm.example/v1',
      ],
      migrationMode: 'apply',
      now: () => new Date('2026-12-08T10:00:00.000Z'),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    })
    openRuntimes.push(runtime)

    const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
    const assistToken = await createAgentGrantToken(runtime.app, adminCookie, {
      operationIds: ['admin.integration-assessment.read', 'admin.integration-assessment.probe'],
      purpose: 'assist',
    })

    // GET lists allowlisted probe endpoints cleanly
    const stateResp = await runtime.app.request('/api/his/v1/admin/integration-assessment', {
      headers: { cookie: adminCookie },
    })
    expect(stateResp.status).toBe(200)
    const state = integrationAssessmentStateResponseSchema.parse(await stateResp.json())
    expect(state.allowedProbeEndpoints.map(item => item.endpointId)).toEqual(
      expect.arrayContaining(['his-fhir', 'his-fhir-backup', 'regional-hie', 'remote-gated-stub']),
    )

    // 1. Intranet allowlisted GET probe succeeds (even when external egress policies are disabled!)
    const getProbeKey = 'w2-15-probe-get-001'
    const getProbeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${assistToken}`,
        'content-type': 'application/json',
        'idempotency-key': getProbeKey,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        readOnlyPath: '/metadata',
        readOnlyQuery: { _format: 'json' },
        method: 'GET',
        portKey: 'diagnostic-report-feed',
      }),
    })
    expect(getProbeResp.status).toBe(200)
    const getProbe = probeIntegrationEndpointResponseSchema.parse(await getProbeResp.json())
    expect(getProbe.data.probe.reachable).toBe(true)
    expect(getProbe.data.probe.method).toBe('GET')
    expect(getProbe.data.probe.statusCode).toBe(200)
    expect(getProbe.data.probe.headersSummary.fhirVersion).toBe('5.0')
    expect(getProbe.data.probe.headersSummary.server).toBe('Hospital-GW/2.4')
    expect(getProbe.data.probe.clockSkewObservedSeconds).toBe(1)
    expect(getProbe.data.probe.capabilitiesDetected).toContain('fhir-media-type')
    expect(getProbe.data.probe.probedByActorKind).toBe('agent')
    expect(getProbe.data.draft.draftRevision).toBe(1)
    expect(getProbe.data.confirmed).toBeNull()
    expect(
      getProbe.data.draft.checklist.ports.find(port => port.portKey === 'diagnostic-report-feed')?.lastProbeResult?.probeId,
    ).toBe(getProbe.data.probe.probeId)

    // Verify stub received ONLY GET with empty body, and zero secret body/cookie leaked into response or disk JSON
    expect(primaryStub.requests).toHaveLength(1)
    expect(primaryStub.requests[0]).toEqual({
      method: 'GET',
      url: '/fhir/metadata?_format=json',
      body: '',
    })
    const persistedJsonText = readFileSync(join(dir, 'integration-assessment.json'), 'utf8')
    expect(persistedJsonText).not.toContain(secretBodyMarker)
    expect(persistedJsonText).not.toContain(secretCookieMarker)
    expect(persistedJsonText).not.toContain('should-never-be-captured')

    // Idempotent retry returns stored receipt and sends ZERO additional HTTP requests
    const replayProbeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${assistToken}`,
        'content-type': 'application/json',
        'idempotency-key': getProbeKey,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        readOnlyPath: '/metadata',
        readOnlyQuery: { _format: 'json' },
        method: 'GET',
        portKey: 'diagnostic-report-feed',
      }),
    })
    expect(replayProbeResp.status).toBe(200)
    expect(await replayProbeResp.json()).toEqual(getProbe)
    expect(primaryStub.requests).toHaveLength(1)

    // 2. HEAD probe succeeds and records HEAD method
    const headProbeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-head-001',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: `${primaryStub.baseUrl}/fhir`,
        readOnlyPath: '/health',
        method: 'HEAD',
      }),
    })
    expect(headProbeResp.status).toBe(200)
    const headProbe = probeIntegrationEndpointResponseSchema.parse(await headProbeResp.json())
    expect(headProbe.data.probe.method).toBe('HEAD')
    expect(headProbe.data.probe.reachable).toBe(true)
    expect(primaryStub.requests[1]).toEqual({
      method: 'HEAD',
      url: '/fhir/health',
      body: '',
    })

    // 3. Write methods / body rejected at schema boundary (0 stub requests)
    const postProbeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-post-denied',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        method: 'POST',
      }),
    })
    expect(postProbeResp.status).toBe(400)
    expect(primaryStub.requests).toHaveLength(2)

    // 4. Unregistered endpoint rejected deterministically (0 requests reach unregisteredStub!)
    const unregisteredResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-unregistered',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: unregisteredStub.baseUrl,
        method: 'GET',
      }),
    })
    expect(unregisteredResp.status).toBe(403)
    expect((await unregisteredResp.json() as { error: { code: string } }).error.code).toBe('PROBE_ENDPOINT_NOT_ALLOWLISTED')
    expect(unregisteredStub.requests).toHaveLength(0)

    // 5. Redirect escaping allowlist to unregistered local server is blocked (0 requests reach unregisteredStub!)
    const escapeRedirectResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-redirect-escape',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        readOnlyPath: '/redirect-escape',
        method: 'GET',
      }),
    })
    expect(escapeRedirectResp.status).toBe(403)
    expect((await escapeRedirectResp.json() as { error: { code: string } }).error.code).toBe('PROBE_REDIRECT_NOT_ALLOWLISTED')
    expect(unregisteredStub.requests).toHaveLength(0)

    // 6. Redirect to cloud metadata IP is blocked
    const metadataRedirectResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-redirect-metadata',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        readOnlyPath: '/redirect-metadata',
        method: 'GET',
      }),
    })
    expect(metadataRedirectResp.status).toBe(403)
    expect(['PROBE_REDIRECT_NOT_ALLOWLISTED', 'PROBE_SSRF_BLOCKED']).toContain(
      (await metadataRedirectResp.json() as { error: { code: string } }).error.code,
    )

    // 7. Redirect to another allowlisted stub succeeds cleanly
    const okRedirectResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-redirect-ok',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        readOnlyPath: '/redirect-ok',
        method: 'GET',
      }),
    })
    expect(okRedirectResp.status).toBe(200)
    const okRedirect = probeIntegrationEndpointResponseSchema.parse(await okRedirectResp.json())
    expect(okRedirect.data.probe.reachable).toBe(true)
    expect(okRedirect.data.probe.redirectCount).toBe(1)
    expect(secondaryAllowlistedStub.requests).toHaveLength(1)
    expect(secondaryAllowlistedStub.requests[0]?.method).toBe('GET')

    // 8. Deployment policy blocks external/public endpoints and policy-gated endpoints when closed
    const publicExternalBlocked = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-public-blocked',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'regional-hie',
        method: 'GET',
      }),
    })
    expect(publicExternalBlocked.status).toBe(403)
    expect((await publicExternalBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

    const publicLlmBlocked = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-llm-blocked',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'https://external-llm.example/v1',
        method: 'GET',
      }),
    })
    expect(publicLlmBlocked.status).toBe(403)
    expect((await publicLlmBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

    const gatedStubBlocked = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-gated-blocked',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'remote-gated-stub',
        method: 'GET',
      }),
    })
    expect(gatedStubBlocked.status).toBe(403)
    expect((await gatedStubBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
    expect(gatedStub.requests).toHaveLength(0)

    // Enable remoteDistribution via admin deployment-policy command -> gated stub now succeeds!
    const enablePolicyResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-enable-remote-dist',
        origin: ORIGIN,
      },
      body: JSON.stringify({ remoteDistribution: true }),
    })
    expect(enablePolicyResp.status).toBe(200)

    const gatedStubAllowed = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-gated-allowed',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'remote-gated-stub',
        method: 'GET',
      }),
    })
    expect(gatedStubAllowed.status).toBe(200)
    expect(gatedStub.requests).toHaveLength(1)
    expect(gatedStub.requests[0]?.method).toBe('GET')
  })

  it('records structured unreachable observations for down allowlisted endpoints without corrupting existing confirmed checklists', async () => {
    const dir = makeTempDir('clinmesh-w2-15-unreachable-')
    // Allocate then immediately close a local port so connection is deterministically refused
    const ephemeral = await startControlledStubServer((_req, res) => {
      res.writeHead(200)
      res.end()
    })
    const closedUrl = ephemeral.baseUrl
    await ephemeral.close()

    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-32-bytes-minimum-w215-03',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w215-03',
      credentialMasterKey: MASTER_KEY,
      databasePath: join(dir, 'clinmesh.sqlite'),
      databaseSynchronous: 'NORMAL',
      demoPassword: TEST_PASSWORD,
      integrationProbeEndpoints: [
        { endpointId: 'down-lis', baseUrl: closedUrl },
      ],
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    })
    openRuntimes.push(runtime)

    const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
    const probeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-probe-down-001',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'down-lis',
        method: 'HEAD',
        portKey: 'service-request-feed',
        timeoutMs: 2_000,
      }),
    })
    expect(probeResp.status).toBe(200)
    const result = probeIntegrationEndpointResponseSchema.parse(await probeResp.json())
    expect(result.data.probe.reachable).toBe(false)
    expect(result.data.probe.statusCode).toBeNull()
    expect(result.data.probe.errorCode).toBeTruthy()
    expect(
      result.data.draft.checklist.ports.find(port => port.portKey === 'service-request-feed')?.lastProbeResult?.reachable,
    ).toBe(false)
  })

  it('guarantees atomic file writes without dirty temp files on failure and preserves SQLite canonicalStateHash on rejected operations', async () => {
    const dir = makeTempDir('clinmesh-w2-15-atomicity-')
    const filePath = join(dir, 'integration-assessment.json')
    const failingStore = new IntegrationAssessmentStore({
      filePath,
      replaceFile: () => {
        throw new Error('SIMULATED_DISK_REPLACE_FAILURE')
      },
    })
    const baseline = {
      schemaVersion: 1 as const,
      workspaceId: 'workspace-demo',
      draft: null,
      confirmed: null,
      updatedAt: '2026-12-08T10:00:00.000Z',
    }
    expect(() => failingStore.write(baseline)).toThrow('SIMULATED_DISK_REPLACE_FAILURE')
    expect(existsSync(filePath)).toBe(false)
    expect(readdirSync(dir).filter(name => name.includes('.tmp-'))).toEqual([])

    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-32-bytes-minimum-w215-04',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w215-04',
      credentialMasterKey: MASTER_KEY,
      databasePath: join(dir, 'clinmesh.sqlite'),
      databaseSynchronous: 'NORMAL',
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    })
    openRuntimes.push(runtime)

    const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
    const firstPropose = await runtime.app.request('/api/his/v1/admin/integration-assessment/proposals', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-atomicity-key-1',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        hospitalId: 'hosp-atomic',
        hospitalNameZh: '原子回滚验证医院',
      }),
    })
    expect(firstPropose.status).toBe(200)
    const snapshotBeforeConflict = readFileSync(filePath, 'utf8')
    const hashBeforeReadOnly = canonicalStateHash(runtime.database)

    // GET never mutates authoritative SQLite state hash
    const readResp = await runtime.app.request('/api/his/v1/admin/integration-assessment', {
      headers: { cookie: adminCookie },
    })
    expect(readResp.status).toBe(200)
    expect(canonicalStateHash(runtime.database)).toBe(hashBeforeReadOnly)

    // Reusing the same idempotency key with a different payload rejects with 409 and leaves disk file untouched
    const conflictResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/proposals', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-atomicity-key-1',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        hospitalId: 'hosp-conflict-different',
      }),
    })
    expect(conflictResp.status).toBe(409)
    expect(readFileSync(filePath, 'utf8')).toBe(snapshotBeforeConflict)
    expect(readdirSync(dir).filter(name => name.includes('.tmp-'))).toEqual([])
  })

  it('blocks IPv6-mapped/NAT64/6to4/CGNAT SSRF bypasses and never misclassifies fc*/fd* public domains as hospital intranet', async () => {
    // 1. 位运算精确校验 IPv6 内嵌 IPv4 与禁段，不误判 fe8::1
    for (const forbiddenIp of [
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:0:169.254.169.254',
      '::169.254.169.254',
      '64:ff9b::169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      '2002:a9fe:a9fe::',
      '100.64.0.1',
      '::ffff:100.64.0.1',
      '0.0.0.1',
      '::',
      'fe80::1',
      'febf::1',
      'fec0::1',
      'ff02::1',
    ]) {
      expect(isAlwaysForbiddenIp(forbiddenIp), forbiddenIp).toBe(true)
    }
    expect(isAlwaysForbiddenIp('fe8::1')).toBe(false)
    expect(isAlwaysForbiddenIp('10.10.0.10')).toBe(false)
    expect(isAlwaysForbiddenIp('fd12:3456::1')).toBe(false)
    expect(isAlwaysForbiddenIp('::1')).toBe(false)

    // 2. parseIntegrationProbeEndpointsEnv 同步拒绝云元数据与 IPv6 内嵌禁址
    for (const badEnv of [
      'meta=http://169.254.169.254/latest',
      'v6-dot=http://[::ffff:169.254.169.254]/latest',
      'v6-hex=http://[::ffff:a9fe:a9fe]/latest',
      'nat64=http://[64:ff9b::169.254.169.254]/latest',
      'to6to4=http://[2002:a9fe:a9fe::]/latest',
      'cgnat=http://100.64.0.1/health',
      'metadata-host=http://metadata.google.internal/',
    ]) {
      expect(() => parseIntegrationProbeEndpointsEnv(badEnv), badEnv).toThrow(/forbidden/i)
    }

    // 3. fc*/fd* 公网域名绝不被 isRfc1918OrUlaPrivateIp 或 isHospitalIntranetUrl 误判为 ULA 院内网，且在 live 默认策略下被拒
    const emptyMatcher = createPrivateHostAllowlistMatcher([])
    const livePolicy = new DeploymentPolicyService({
      worldMode: 'live',
      isDevelopmentMode: false,
    })
    for (const evilDomain of ['https://fc.evil.com/fhir', 'https://fd-api.example.com/v1']) {
      const parsed = new URL(evilDomain)
      expect(isRfc1918OrUlaPrivateIp(parsed.hostname), evilDomain).toBe(false)
      expect(isHospitalIntranetUrl(parsed, emptyMatcher), evilDomain).toBe(false)
      expect(livePolicy.isIntegrationProbeAllowed({ url: evilDomain, endpointSource: 'integration-probe' }), evilDomain).toBe(false)
      expect(() => livePolicy.assertIntegrationProbeAllowed({ url: evilDomain, endpointSource: 'integration-probe' })).toThrow(/部署策略关闭/)
    }
    expect(isRfc1918OrUlaPrivateIp('fd12:3456::1')).toBe(true)
    expect(isRfc1918OrUlaPrivateIp('fc00::1')).toBe(true)
    expect(isHospitalIntranetUrl(new URL('http://[fd12:3456::1]:8080/fhir'), emptyMatcher)).toBe(true)
    expect(livePolicy.isIntegrationProbeAllowed({ url: 'http://[fd12:3456::1]:8080/fhir', endpointSource: 'integration-probe' })).toBe(true)

    // 4. IntegrationEndpointProber 同步拒绝全部 IPv6 映射/NAT64/6to4 禁址（含直接目标与 302 重定向目标）
    const prober = new IntegrationEndpointProber({
      deploymentPolicy: livePolicy,
      integrationProbeEndpoints: [
        { endpointId: 'mapped-dot', baseUrl: 'http://[::ffff:169.254.169.254]' },
        { endpointId: 'mapped-hex', baseUrl: 'http://[::ffff:a9fe:a9fe]' },
        { endpointId: 'nat64', baseUrl: 'http://[64:ff9b::169.254.169.254]' },
        { endpointId: 'to-6to4', baseUrl: 'http://[2002:a9fe:a9fe::]' },
      ],
    })
    try {
      for (const endpoint of [
        'mapped-dot',
        'mapped-hex',
        'nat64',
        'to-6to4',
        'http://[::ffff:169.254.169.254]/latest',
        'http://[::ffff:a9fe:a9fe]/latest',
        'http://[64:ff9b::169.254.169.254]/latest',
        'http://[2002:a9fe:a9fe::]/latest',
      ]) {
        expect(() => prober.resolveAndAuthorizeTarget({
          endpoint,
          method: 'GET',
          timeoutMs: 1_000,
        }), endpoint).toThrow(/禁止访问/)
      }
    } finally {
      await prober.close()
    }
  })

  it('rejects sensitive query params on explicit endpoint URLs, strips query strings on redirect persistence, enforces shared total timeout budget, validates workspace ownership, and replays probe receipts before preflight', async () => {
    const dir = makeTempDir('clinmesh-w2-15-hardening-')
    const redirectSecret = 'TOP_SECRET_REDIRECT_TOKEN_987654'
    const querySecret = 'TOP_SECRET_API_KEY_123456'

    const targetStub = await startControlledStubServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json; fhirVersion=5.0' })
      res.end(JSON.stringify({ ok: true }))
    })
    let slowHopsHit = 0
    const primaryStub = await startControlledStubServer((req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0]!
      if (reqPath === '/fhir/redirect-secret-query') {
        res.writeHead(302, {
          location: `${targetStub.baseUrl}/fhir/metadata?token=${redirectSecret}&safe=1`,
        })
        res.end()
        return
      }
      if (reqPath === '/fhir/slow-hop-1') {
        slowHopsHit += 1
        setTimeout(() => {
          res.writeHead(302, { location: `${primaryStub.baseUrl}/fhir/slow-hop-2` })
          res.end()
        }, 120)
        return
      }
      if (reqPath === '/fhir/slow-hop-2') {
        slowHopsHit += 1
        setTimeout(() => {
          res.writeHead(302, { location: `${primaryStub.baseUrl}/fhir/slow-hop-3` })
          res.end()
        }, 120)
        return
      }
      if (reqPath === '/fhir/slow-hop-3') {
        slowHopsHit += 1
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
        }, 120)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-auth-secret-32-bytes-minimum-w215-05',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w215-05',
      credentialMasterKey: MASTER_KEY,
      databasePath: join(dir, 'clinmesh.sqlite'),
      databaseSynchronous: 'NORMAL',
      demoPassword: TEST_PASSWORD,
      deploymentPolicy: {
        ...createDefaultDeploymentPolicy('live', { isDevelopmentMode: false }),
        remoteDistribution: true,
      },
      integrationProbeEndpoints: [
        { endpointId: 'his-fhir', baseUrl: `${primaryStub.baseUrl}/fhir` },
        { endpointId: 'his-target', baseUrl: `${targetStub.baseUrl}/fhir` },
        {
          endpointId: 'gated-replay-target',
          baseUrl: `${targetStub.baseUrl}/gated`,
          requiredPolicyKey: 'remote-distribution',
        },
      ],
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    })
    openRuntimes.push(runtime)

    const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')

    // 1. 显式 endpoint URL 夹带 ?api_key=SECRET 被拒（400），零网络请求且不泄露 SECRET
    const sensitiveUrlResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-sensitive-query-1',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: `${primaryStub.baseUrl}/fhir/metadata?api_key=${querySecret}`,
        method: 'GET',
      }),
    })
    expect(sensitiveUrlResp.status).toBe(400)
    const sensitiveErrText = await sensitiveUrlResp.text()
    expect(sensitiveErrText).toContain('PROBE_SENSITIVE_QUERY_FORBIDDEN')
    expect(sensitiveErrText).not.toContain(querySecret)
    expect(primaryStub.requests).toHaveLength(0)

    // 2. 302 重定向携带 ?token=SECRET 时，响应与持久化 JSON 均完全剥离查询串且不含 SECRET
    const redirectProbeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-redirect-strip-query-1',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        readOnlyPath: '/redirect-secret-query',
        method: 'GET',
      }),
    })
    expect(redirectProbeResp.status).toBe(200)
    const redirectRawText = await redirectProbeResp.text()
    expect(redirectRawText).not.toContain(redirectSecret)
    expect(redirectRawText).not.toContain('?token=')
    const redirectParsed = probeIntegrationEndpointResponseSchema.parse(JSON.parse(redirectRawText))
    expect(redirectParsed.data.probe.endpointUrl).toBe(`${targetStub.baseUrl}/fhir/metadata`)
    expect(redirectParsed.data.probe.endpointUrl).not.toContain('?')

    const assessmentFilePath = join(dir, 'integration-assessment.json')
    const persistedText = readFileSync(assessmentFilePath, 'utf8')
    expect(persistedText).not.toContain(redirectSecret)
    expect(persistedText).not.toContain('?token=')
    expect(persistedText).not.toContain(querySecret)

    // 3. 跨多跳重定向共享统一总超时预算（3 跳 × 120ms = 360ms > timeoutMs 220ms -> 判定超时而非放行至 4*220ms）
    const timeoutStartMs = Date.now()
    const timeoutProbeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-total-timeout-1',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'his-fhir',
        readOnlyPath: '/slow-hop-1',
        method: 'GET',
        timeoutMs: 220,
      }),
    })
    const timeoutElapsedMs = Date.now() - timeoutStartMs
    expect(timeoutProbeResp.status).toBe(200)
    const timeoutParsed = probeIntegrationEndpointResponseSchema.parse(await timeoutProbeResp.json())
    expect(timeoutParsed.data.probe.reachable).toBe(false)
    expect(timeoutParsed.data.probe.errorCode).toBe('PROBE_TIMEOUT')
    expect(slowHopsHit).toBeLessThan(3)
    expect(timeoutElapsedMs).toBeLessThan(650)

    // 4. replayIfExists 优先于部署策略/白名单预检：先成功探测并提交回执，随后关闭 remoteDistribution 策略，
    //    复用同一幂等键与入参仍原样重放既有回执且不再发起网络探测
    const gatedReplayKey = 'w2-15-replay-before-policy-1'
    const firstGatedResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': gatedReplayKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'gated-replay-target',
        method: 'GET',
      }),
    })
    expect(firstGatedResp.status).toBe(200)
    const firstGated = probeIntegrationEndpointResponseSchema.parse(await firstGatedResp.json())
    const targetCountAfterFirst = targetStub.requests.length

    const disablePolicyResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-disable-remote-dist-for-replay',
        origin: ORIGIN,
      },
      body: JSON.stringify({ remoteDistribution: false }),
    })
    expect(disablePolicyResp.status).toBe(200)

    const replayedGatedResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/probe', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': gatedReplayKey,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        endpoint: 'gated-replay-target',
        method: 'GET',
      }),
    })
    expect(replayedGatedResp.status).toBe(200)
    expect(await replayedGatedResp.json()).toEqual(firstGated)
    expect(targetStub.requests.length).toBe(targetCountAfterFirst)

    // 5. 跨工作区文件归属校验：若磁盘 integration-assessment.json 属于另一 workspaceId，读与写均返回 409
    const store = new IntegrationAssessmentStore({ filePath: assessmentFilePath })
    const savedDoc = store.read()!
    store.write({ ...savedDoc, workspaceId: 'workspace-other-tenant' })

    const mismatchReadResp = await runtime.app.request('/api/his/v1/admin/integration-assessment', {
      headers: { cookie: adminCookie },
    })
    expect(mismatchReadResp.status).toBe(409)
    expect((await mismatchReadResp.json() as { error: { code: string } }).error.code).toBe(
      'INTEGRATION_ASSESSMENT_WORKSPACE_MISMATCH',
    )

    const mismatchProposeResp = await runtime.app.request('/api/his/v1/admin/integration-assessment/proposals', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'idempotency-key': 'w2-15-workspace-mismatch-propose',
        origin: ORIGIN,
      },
      body: JSON.stringify({ hospitalNameZh: '不应覆盖他人工作区清单' }),
    })
    expect(mismatchProposeResp.status).toBe(409)
    expect((await mismatchProposeResp.json() as { error: { code: string } }).error.code).toBe(
      'INTEGRATION_ASSESSMENT_WORKSPACE_MISMATCH',
    )
    expect(store.read()?.workspaceId).toBe('workspace-other-tenant')
  })
})
