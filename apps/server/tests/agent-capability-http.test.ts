import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentCapabilityContextSchema,
  agentCapabilityGrantListSchema,
  agentCapabilityGrantSchema,
  agentCapabilityGrantViewSchema,
  agentClientListSchema,
  agentClientSchema,
  revokedAgentCapabilityGrantSchema,
} from '@clinmesh/contracts/agent'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  PRACTITIONER_ROLE_HEADER,
  registrationCatalogSchema,
  registrationResponseSchema,
  sessionContextSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  commandReceiptLookupSchema,
} from '@clinmesh/contracts/his-operations'
import { fhirResourceSchema, operationOutcomeSchema } from '@clinmesh/contracts/fhir'
import { z } from 'zod'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { AuditQuery } from '../src/kernel/index.ts'

const fhirBundleSchema = z.object({
  entry: z.array(z.object({
    resource: fhirResourceSchema,
  })),
  resourceType: z.literal('Bundle'),
})

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()))
})

async function createRuntime(
  now?: () => Date,
  options: {
    readonly autoCleanup?: boolean
    readonly databasePath?: string
  } = {},
) {
  const ownedDirectory = options.databasePath === undefined
    ? await mkdtemp(join(tmpdir(), 'clinmesh-agent-capability-'))
    : undefined
  const databasePath = options.databasePath ?? join(ownedDirectory!, 'clinmesh.sqlite')
  const password = 'synthetic-agent-capability-password'
  const runtime = await createClinMeshRuntime({
    authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-agent-capability-secret-32-bytes',
    cursorSecret: 'synthetic-agent-capability-cursor-secret',
    databasePath,
    demoPassword: password,
    migrationMode: 'apply',
    ...(now === undefined ? {} : { now }),
    trustedOrigins: ['http://localhost'],
  })
  if (options.autoCleanup !== false) {
    cleanups.push(async () => {
      await runtime.close()
      if (ownedDirectory !== undefined) {
        await rm(ownedDirectory, { force: true, recursive: true })
      }
    })
  }
  return { databasePath, password, runtime }
}

async function signIn(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  password: string,
  email = 'admin@demo.clinmesh.local',
) {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    body: JSON.stringify({ email, password }),
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    method: 'POST',
  })
  expect(response.status).toBe(200)
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
}

async function parseApiError(response: Response) {
  return apiErrorSchema.parse(await response.json())
}

describe('Agent Capability Grant HTTP authentication', () => {
  it('rejects an unknown operation before creating a Grant', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const headers = {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': 'agent-unknown-operation-1',
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const client = agentClientSchema.parse(await (await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Unknown operation test agent' }),
      headers,
      method: 'POST',
    })).json())

    const response = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['missing.operation'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3_600,
      }),
      headers,
      method: 'POST',
    })

    expect(response.status).toBe(400)
    expect(await parseApiError(response)).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    })
  })

  it('requires the selected Acting Practitioner Role to be administrator for Agent control', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const selectRoleResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
      }),
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
      method: 'POST',
    })
    expect(selectRoleResponse.status).toBe(200)

    const response = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Wrong acting role agent' }),
      headers: {
        'content-type': 'application/json',
        cookie,
        'idempotency-key': 'agent-control-wrong-role-1',
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
      method: 'POST',
    })

    expect(response.status).toBe(403)
    expect(await parseApiError(response)).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
    expect(new AuditQuery(runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).some(event => event.operation.startsWith('agent-'))).toBe(false)
  })

  it('protects FHIR metadata with authentication and the Grant operation allowlist', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const mutationHeaders = {
      'content-type': 'application/json',
      cookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const clientResponse = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Synthetic FHIR metadata agent' }),
      headers: { ...mutationHeaders, 'idempotency-key': 'fhir-metadata-client-1' },
      method: 'POST',
    })
    const client = agentClientSchema.parse(await clientResponse.json())
    const mintGrant = async (operationIds: string[], key: string) => {
      const response = await runtime.app.request('/api/agent/v1/grants', {
        body: JSON.stringify({
          agentClientId: client.agentClientId,
          operationIds,
          practitionerRoleId: 'practitioner-role-outpatient-doctor',
          ttlSeconds: 3600,
        }),
        headers: { ...mutationHeaders, 'idempotency-key': key },
        method: 'POST',
      })
      return agentCapabilityGrantSchema.parse(await response.json())
    }
    const deniedGrant = await mintGrant(['patient.search'], 'fhir-metadata-denied-grant-1')
    const allowedGrant = await mintGrant(['fhir.metadata.read'], 'fhir-metadata-allowed-grant-1')

    const [missing, invalid, denied, allowed] = await Promise.all([
      runtime.app.request('/fhir/R5/metadata'),
      runtime.app.request('/fhir/R5/metadata', {
        headers: { authorization: `Bearer cma_${'0'.repeat(40)}` },
      }),
      runtime.app.request('/fhir/R5/metadata', {
        headers: { authorization: `Bearer ${deniedGrant.token}` },
      }),
      runtime.app.request('/fhir/R5/metadata', {
        headers: { authorization: `Bearer ${allowedGrant.token}` },
      }),
    ])

    expect([missing.status, invalid.status, denied.status, allowed.status]).toEqual([401, 401, 403, 200])
    expect(operationOutcomeSchema.parse(await missing.json()).issue[0]?.code).toBe('login')
    expect(operationOutcomeSchema.parse(await invalid.json()).issue[0]?.code).toBe('login')
    expect(operationOutcomeSchema.parse(await denied.json()).issue[0]?.code).toBe('forbidden')
  })

  it('lets a human administrator inspect and disable Agent credentials without returning token material', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const mutationHeaders = {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': 'agent-inspect-control-1',
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const clientResponse = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Inspectable synthetic agent' }),
      headers: mutationHeaders,
      method: 'POST',
    })
    const client = agentClientSchema.parse(await clientResponse.json())
    const replayedClientResponse = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Inspectable synthetic agent' }),
      headers: mutationHeaders,
      method: 'POST',
    })
    expect(agentClientSchema.parse(await replayedClientResponse.json())).toEqual(client)
    const grantResponse = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3600,
      }),
      headers: mutationHeaders,
      method: 'POST',
    })
    const grant = agentCapabilityGrantSchema.parse(await grantResponse.json())

    const [clientsResponse, clientDetailResponse, grantsResponse, grantDetailResponse] = await Promise.all([
      runtime.app.request('/api/agent/v1/clients', { headers: { cookie } }),
      runtime.app.request(`/api/agent/v1/clients/${client.agentClientId}`, { headers: { cookie } }),
      runtime.app.request('/api/agent/v1/grants', { headers: { cookie } }),
      runtime.app.request(`/api/agent/v1/grants/${grant.grantId}`, { headers: { cookie } }),
    ])
    expect([
      clientsResponse.status,
      clientDetailResponse.status,
      grantsResponse.status,
      grantDetailResponse.status,
    ]).toEqual([200, 200, 200, 200])
    const clients = agentClientListSchema.parse(await clientsResponse.json())
    const clientDetail = agentClientSchema.parse(await clientDetailResponse.json())
    const grants = agentCapabilityGrantListSchema.parse(await grantsResponse.json())
    const grantDetail = agentCapabilityGrantViewSchema.parse(await grantDetailResponse.json())
    expect(clients.items).toContainEqual(expect.objectContaining({
      agentClientId: client.agentClientId,
      name: 'Inspectable synthetic agent',
      status: 'active',
    }))
    expect(clientDetail).toMatchObject({ agentClientId: client.agentClientId, status: 'active' })
    expect(grants.items).toContainEqual(expect.objectContaining({
      agentClientId: client.agentClientId,
      grantId: grant.grantId,
      operationIds: ['reference.diagnoses.search'],
      status: 'active',
    }))
    expect(grantDetail).toMatchObject({ grantId: grant.grantId, status: 'active' })
    expect(JSON.stringify({ clients, clientDetail, grants, grantDetail })).not.toContain(grant.token)

    const disabledResponse = await runtime.app.request(
      `/api/agent/v1/clients/${client.agentClientId}/actions/disable`,
      {
        body: '{}',
        headers: mutationHeaders,
        method: 'POST',
      },
    )
    expect(disabledResponse.status).toBe(200)
    expect(agentClientSchema.parse(await disabledResponse.json())).toMatchObject({
      agentClientId: client.agentClientId,
      status: 'disabled',
    })
    const denied = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=diabetes',
      { headers: { authorization: `Bearer ${grant.token}` } },
    )
    expect(denied.status).toBe(401)
    expect(await parseApiError(denied)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })
    expect(new AuditQuery(runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).filter(event => event.operation.startsWith('agent-')).map(event => event.operation)).toEqual([
      'agent-client.create',
      'agent-grant.create',
      'agent-client.disable',
    ])
  })

  it('stores only the token hash and enforces its role-bound operation allowlist', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const mutationHeaders = {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': 'agent-allowlist-control-1',
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }

    const clientResponse = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Synthetic whole-HIS agent' }),
      headers: mutationHeaders,
      method: 'POST',
    })
    expect(clientResponse.status).toBe(200)
    const client = agentClientSchema.parse(await clientResponse.json())

    const grantResponse = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3600,
      }),
      headers: mutationHeaders,
      method: 'POST',
    })
    expect(grantResponse.status).toBe(200)
    const grant = agentCapabilityGrantSchema.parse(await grantResponse.json())
    expect(grant.token).toMatch(/^cma_[a-f0-9]{40}$/)

    const persisted = runtime.database.driver.prepare(
      'SELECT token_hash FROM agent_capability_grant WHERE grant_id = ?',
    ).get(grant.grantId) as { token_hash: string }
    expect(persisted.token_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(persisted.token_hash).not.toContain(grant.token)
    const grantPrimaryKey = (runtime.database.driver.prepare(
      'PRAGMA table_info(agent_capability_grant)',
    ).all() as Array<{ name: string; pk: number }>)
      .filter(column => column.pk > 0)
      .toSorted((left, right) => left.pk - right.pk)
      .map(column => column.name)
    expect(grantPrimaryKey).toEqual(['workspace_id', 'epoch', 'grant_id'])
    expect((runtime.database.driver.prepare(
      'PRAGMA table_info(agent_capability_grant)',
    ).all() as Array<{ name: string }>).map(column => column.name))
      .not.toContain('operation_ids_json')
    expect(runtime.database.driver.prepare(`
      SELECT operation_id FROM agent_grant_operation
      WHERE workspace_id = ? AND epoch = ? AND grant_id = ?
      ORDER BY operation_id
    `).all('workspace-demo', 'epoch-1', grant.grantId)).toEqual([
      { operation_id: 'reference.diagnoses.search' },
    ])
    const persistedReceipt = runtime.database.driver.prepare(`
      SELECT response_json FROM command_receipt
      WHERE operation = 'agent-grant.create' AND idempotency_key = ?
    `).get('agent-allowlist-control-1') as { response_json: string }
    expect(persistedReceipt.response_json).not.toContain(grant.token)
    const replayedGrant = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3600,
      }),
      headers: mutationHeaders,
      method: 'POST',
    })
    expect(replayedGrant.status).toBe(409)
    expect(await parseApiError(replayedGrant)).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_REUSED' },
    })

    const contextResponse = await runtime.app.request('/api/agent/v1/context', {
      headers: { authorization: `Bearer ${grant.token}` },
    })
    expect(contextResponse.status).toBe(200)
    const contextBody = JSON.stringify(agentCapabilityContextSchema.parse(await contextResponse.json()))
    expect(contextBody).not.toContain(grant.token)
    expect(JSON.parse(contextBody)).toMatchObject({
      actor: {
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
      },
      grant: {
        grantId: grant.grantId,
        operationIds: ['reference.diagnoses.search'],
      },
    })

    const allowed = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=diabetes',
      { headers: { authorization: `Bearer ${grant.token}` } },
    )
    expect(allowed.status).toBe(200)

    const denied = await runtime.app.request(
      '/api/his/v1/billing/queue?category=laboratory&status=pending&page=1&pageSize=20',
      { headers: { authorization: `Bearer ${grant.token}` } },
    )
    expect(denied.status).toBe(403)
    expect(await parseApiError(denied)).toMatchObject({
      error: { code: 'OPERATION_NOT_ALLOWED' },
    })

    const revoked = await runtime.app.request(
      `/api/agent/v1/grants/${grant.grantId}/actions/revoke`,
      {
        body: '{}',
        headers: mutationHeaders,
        method: 'POST',
      },
    )
    expect(revoked.status).toBe(200)
    revokedAgentCapabilityGrantSchema.parse(await revoked.json())
    const afterRevocation = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=diabetes',
      { headers: { authorization: `Bearer ${grant.token}` } },
    )
    expect(afterRevocation.status).toBe(401)
    expect(await parseApiError(afterRevocation)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })
  })

  it('does not fall back to a human Cookie when an Agent Authorization header is malformed', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const response = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=diabetes',
      {
        headers: {
          authorization: 'Bearer cma_invalid',
          cookie,
        },
      },
    )

    expect(response.status).toBe(401)
    expect(await parseApiError(response)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })
  })

  it('does not let a token-shaped Authorization header bypass human control-plane CSRF', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const response = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'CSRF bypass attempt' }),
      headers: {
        authorization: `Bearer cma_${'0'.repeat(40)}`,
        'content-type': 'application/json',
        cookie,
        'idempotency-key': 'csrf-bypass-attempt-1',
      },
      method: 'POST',
    })

    expect(response.status).toBe(403)
    expect(await parseApiError(response)).toMatchObject({
      error: { code: 'CSRF_REJECTED' },
    })
  })

  it('rejects an otherwise unchanged token immediately after its Grant expires', async () => {
    let now = new Date('2026-08-31T00:00:00.000Z')
    const { password, runtime } = await createRuntime(() => now)
    const cookie = await signIn(runtime, password)
    const headers = {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': 'agent-expiry-control-1',
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const clientResponse = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Expiring synthetic agent' }),
      headers,
      method: 'POST',
    })
    const client = agentClientSchema.parse(await clientResponse.json())
    const grantResponse = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 60,
      }),
      headers,
      method: 'POST',
    })
    const grant = agentCapabilityGrantSchema.parse(await grantResponse.json())
    const path = '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=diabetes'

    expect((await runtime.app.request(path, {
      headers: { authorization: `Bearer ${grant.token}` },
    })).status).toBe(200)
    now = new Date('2026-08-31T00:01:01.000Z')
    const expired = await runtime.app.request(path, {
      headers: { authorization: `Bearer ${grant.token}` },
    })
    expect(expired.status).toBe(401)
    expect(await parseApiError(expired)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })
  })

  it('ignores forged context headers and invalidates a Grant when its Epoch is reset', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const mutationHeaders = {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': 'agent-epoch-control-1',
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const clientResponse = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Epoch-bound synthetic agent' }),
      headers: mutationHeaders,
      method: 'POST',
    })
    const client = agentClientSchema.parse(await clientResponse.json())
    const grantResponse = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3600,
      }),
      headers: mutationHeaders,
      method: 'POST',
    })
    const grant = agentCapabilityGrantSchema.parse(await grantResponse.json())
    const agentHeaders = {
      authorization: `Bearer ${grant.token}`,
      'x-clinmesh-epoch': 'epoch-forged',
      'x-clinmesh-practitioner-role-id': 'practitioner-role-administrator',
      'x-clinmesh-scenario-run-id': 'scenario-run-forged',
      'x-clinmesh-workspace-id': 'workspace-forged',
    }
    const contextResponse = await runtime.app.request('/api/agent/v1/context', {
      headers: agentHeaders,
    })
    expect(contextResponse.status).toBe(200)
    expect(agentCapabilityContextSchema.parse(await contextResponse.json())).toMatchObject({
      actor: {
        epoch: 'epoch-1',
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
    })

    const resetResponse = await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      {
        body: '{}',
        headers: {
          ...mutationHeaders,
          'idempotency-key': 'agent-grant-epoch-reset-1',
        },
        method: 'POST',
      },
    )
    expect(resetResponse.status).toBe(200)
    const afterReset = await runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=diabetes',
      { headers: agentHeaders },
    )
    expect(afterReset.status).toBe(401)
    expect(await parseApiError(afterReset)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })
  })

  it('invalidates Grants when their Catalog hash or Workspace policy version becomes stale', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const headers = {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': 'agent-version-client-1',
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const clientResponse = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Version-bound synthetic agent' }),
      headers,
      method: 'POST',
    })
    const client = agentClientSchema.parse(await clientResponse.json())
    let grantSequence = 0
    const createGrant = async () => {
      grantSequence += 1
      const response = await runtime.app.request('/api/agent/v1/grants', {
        body: JSON.stringify({
          agentClientId: client.agentClientId,
          operationIds: ['reference.diagnoses.search'],
          practitionerRoleId: 'practitioner-role-outpatient-doctor',
          ttlSeconds: 3600,
        }),
        headers: { ...headers, 'idempotency-key': `agent-version-grant-${grantSequence}` },
        method: 'POST',
      })
      return agentCapabilityGrantSchema.parse(await response.json())
    }
    const requestWith = (token: string) => runtime.app.request(
      '/api/his/v1/reference-catalogs/diagnoses?page=1&pageSize=20&query=diabetes',
      { headers: { authorization: `Bearer ${token}` } },
    )

    const catalogGrant = await createGrant()
    runtime.database.driver.prepare(`
      UPDATE agent_capability_grant SET catalog_hash = ? WHERE grant_id = ?
    `).run('0'.repeat(64), catalogGrant.grantId)
    expect((await requestWith(catalogGrant.token)).status).toBe(401)

    const policyGrant = await createGrant()
    runtime.database.driver.prepare(`
      UPDATE workspace SET policy_version = policy_version + 1 WHERE workspace_id = ?
    `).run('workspace-demo')
    expect((await requestWith(policyGrant.token)).status).toBe(401)
  })

  it('authorizes admin.authored-case-pack.read and prepare via Bearer Agent Capability Grant and enforces allowlists', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const headers = {
      'content-type': 'application/json',
      cookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const client = agentClientSchema.parse(await (await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Authored pack admin agent' }),
      headers: { ...headers, 'idempotency-key': 'authored-pack-agent-client-1' },
      method: 'POST',
    })).json())
    const readOnlyGrant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['admin.authored-case-pack.read'],
        practitionerRoleId: 'practitioner-role-administrator',
        ttlSeconds: 3600,
      }),
      headers: { ...headers, 'idempotency-key': 'authored-pack-read-grant-1' },
      method: 'POST',
    })).json())
    const fullGrant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['admin.authored-case-pack.read', 'admin.authored-case-pack.prepare', 'command.receipt.get'],
        practitionerRoleId: 'practitioner-role-administrator',
        purpose: 'evaluation',
        ttlSeconds: 3600,
      }),
      headers: { ...headers, 'idempotency-key': 'authored-pack-full-grant-1' },
      method: 'POST',
    })).json())

    const readRes = await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack', {
      headers: { authorization: `Bearer ${readOnlyGrant.token}` },
    })
    expect(readRes.status).toBe(200)
    expect(await readRes.json()).toMatchObject({ readyCount: 0, totalCount: 5 })

    const deniedPrepare = await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack/prepare', {
      body: JSON.stringify({ input: { expectedEpoch: 'epoch-1' } }),
      headers: {
        authorization: `Bearer ${readOnlyGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'authored-pack-denied-prepare-1',
      },
      method: 'POST',
    })
    expect(deniedPrepare.status).toBe(403)
    expect(await parseApiError(deniedPrepare)).toMatchObject({ error: { code: 'OPERATION_NOT_ALLOWED' } })

    const prepareKey = 'authored-pack-grant-prepare-1'
    const prepareRes = await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack/prepare', {
      body: JSON.stringify({ input: { expectedEpoch: 'epoch-1' } }),
      headers: {
        authorization: `Bearer ${fullGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': prepareKey,
      },
      method: 'POST',
    })
    expect(prepareRes.status).toBe(200)
    expect((await prepareRes.json()).data).toMatchObject({ readyCount: 5, totalCount: 5 })

    const receiptRes = await runtime.app.request(
      `/api/his/v1/command-receipts?operationId=admin.authored-case-pack.prepare&idempotencyKey=${prepareKey}`,
      { headers: { authorization: `Bearer ${fullGrant.token}` } },
    )
    expect(receiptRes.status).toBe(200)
    expect(commandReceiptLookupSchema.parse(await receiptRes.json())).toMatchObject({
      agentGrantId: fullGrant.grantId,
      idempotencyKey: prepareKey,
      operationId: 'admin.authored-case-pack.prepare',
      status: 'completed',
    })
  })

  it('issues assist and evaluation Grants in sandbox and records agentGrantId across receipts, audits, FHIR AuditEvent, and Provenance', async () => {
    const { password, runtime } = await createRuntime()
    const [adminCookie, registrarCookie] = await Promise.all([
      signIn(runtime, password, 'admin@demo.clinmesh.local'),
      signIn(runtime, password, 'registrar@demo.clinmesh.local'),
    ])
    const adminMutationHeaders = {
      'content-type': 'application/json',
      cookie: adminCookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const client = agentClientSchema.parse(await (await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Evaluation tracking synthetic agent' }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'eval-track-client-1' },
      method: 'POST',
    })).json())

    const assistGrant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'eval-track-assist-grant-1' },
      method: 'POST',
    })).json())
    expect(assistGrant.purpose).toBe('assist')

    const evalGrant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['triage.record'],
        practitionerRoleId: 'practitioner-role-triage-nurse',
        purpose: 'evaluation',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'eval-track-eval-grant-1' },
      method: 'POST',
    })).json())
    expect(evalGrant.purpose).toBe('evaluation')

    const grantsList = agentCapabilityGrantListSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      headers: { cookie: adminCookie },
    })).json())
    expect(grantsList.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ grantId: assistGrant.grantId, purpose: 'assist' }),
      expect.objectContaining({ grantId: evalGrant.grantId, purpose: 'evaluation' }),
    ]))

    const evalContext = agentCapabilityContextSchema.parse(await (await runtime.app.request('/api/agent/v1/context', {
      headers: { authorization: `Bearer ${evalGrant.token}` },
    })).json())
    expect(evalContext.grant).toMatchObject({
      grantId: evalGrant.grantId,
      purpose: 'evaluation',
    })

    // Prepare a real outpatient visit via HTTP so the evaluation agent can execute triage.record (which creates Provenance).
    const regCatalog = registrationCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })).json())
    const registrarMutationHeaders = {
      'content-type': 'application/json',
      cookie: registrarCookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
    }
    const createdPatient = createPatientResponseSchema.parse(await (await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1990-04-12',
          gender: 'female',
          identifier: 'SYN-EVAL-GRANT-001',
          name: '合成评测授权患者',
        },
      }),
      headers: { ...registrarMutationHeaders, 'idempotency-key': 'eval-track-patient-1' },
      method: 'POST',
    })).json())
    const registration = registrationResponseSchema.parse(await (await runtime.app.request('/api/his/v1/registrations/actions/register', {
      body: JSON.stringify({
        expectedVersions: { [`Patient/${createdPatient.data.patient.id}`]: createdPatient.data.patient.versionId },
        input: {
          departmentId: regCatalog.departments[0]!.id,
          locationId: regCatalog.locations[0]!.id,
          patientId: createdPatient.data.patient.id,
          visitDate: regCatalog.virtualDate,
          visitTypeId: regCatalog.visitTypes[0]!.id,
        },
      }),
      headers: { ...registrarMutationHeaders, 'idempotency-key': 'eval-track-reg-1' },
      method: 'POST',
    })).json())

    const triageKey = 'eval-track-triage-1'
    const triageResponse = await runtime.app.request(
      `/api/his/v1/encounters/${registration.data.encounterId}/actions/record-triage`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${registration.data.encounterId}`]: '1',
            [`Task/${registration.data.queueTaskId}`]: '1',
          },
          input: {
            acuityCode: 'level-3',
            bloodPressure: { diastolicMmHg: 78, systolicMmHg: 118 },
            chiefComplaint: '发热伴咽痛 1 天',
            oxygenSaturationPct: 98,
            pulseBpm: 86,
            respirationBpm: 18,
            temperatureC: 37.8,
          },
        }),
        headers: {
          authorization: `Bearer ${evalGrant.token}`,
          'content-type': 'application/json',
          'idempotency-key': triageKey,
        },
        method: 'POST',
      },
    )
    expect(triageResponse.status).toBe(200)
    const triageResult = triageResponseSchema.parse(await triageResponse.json())

    // 1. Command receipt returns agentGrantId and resolves back to the evaluation grant purpose
    const receiptRes = await runtime.app.request(
      `/api/his/v1/command-receipts?operationId=triage.record&idempotencyKey=${triageKey}`,
      { headers: { authorization: `Bearer ${evalGrant.token}` } },
    )
    expect(receiptRes.status).toBe(200)
    const receipt = commandReceiptLookupSchema.parse(await receiptRes.json())
    expect(receipt.agentGrantId).toBe(evalGrant.grantId)

    const lookedUpGrant = agentCapabilityGrantViewSchema.parse(await (await runtime.app.request(
      `/api/agent/v1/grants/${receipt.agentGrantId}`,
      { headers: { cookie: adminCookie } },
    )).json())
    expect(lookedUpGrant.purpose).toBe('evaluation')

    // 2. AuditQuery records agentGrantId and attributes the actor to the agent (not the nurse/doctor)
    const triageAudit = new AuditQuery(runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).find(event => event.auditId === triageResult.auditId)
    expect(triageAudit).toMatchObject({
      actorId: client.actorId,
      agentGrantId: evalGrant.grantId,
      operation: 'encounter.record-triage',
      outcome: 'success',
    })
    expect(triageAudit?.actorId).not.toBe('actor-triage-nurse')

    // 3. FHIR AuditEvent projection records agentGrantId on the agent requestor entry
    const auditEventRes = await runtime.app.request(`/fhir/R5/AuditEvent/${triageResult.auditId}`, {
      headers: { cookie: adminCookie },
    })
    expect(auditEventRes.status).toBe(200)
    expect(fhirResourceSchema.parse(await auditEventRes.json())).toMatchObject({
      agent: [
        expect.objectContaining({
          extension: [{
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id',
            valueString: evalGrant.grantId,
          }],
          requestor: true,
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: client.actorId,
            },
          },
        }),
        expect.objectContaining({
          requestor: false,
          type: { text: 'Acting practitioner' },
        }),
      ],
    })

    // 4. FHIR Provenance agent entry records agentGrantId and agent actor identity
    // 管理员不可读取患者临床 Provenance，当日分诊护士可按分诊范围读取。
    const adminProvenanceBundle = fhirBundleSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Provenance?target=${encodeURIComponent(`Observation/${triageResult.data.observationId}`)}`,
      { headers: { cookie: adminCookie } },
    )).json())
    expect(adminProvenanceBundle.entry ?? []).toHaveLength(0)

    const triageCookie = await signIn(runtime, password, 'triage@demo.clinmesh.local')
    const provenanceBundle = fhirBundleSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Provenance?target=${encodeURIComponent(`Observation/${triageResult.data.observationId}`)}`,
      { headers: { cookie: triageCookie } },
    )).json())
    expect(provenanceBundle.entry).toHaveLength(1)
    expect(provenanceBundle.entry[0]!.resource).toMatchObject({
      agent: [
        expect.objectContaining({
          extension: [{
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/agent-grant-id',
            valueString: evalGrant.grantId,
          }],
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: client.actorId,
            },
          },
        }),
        expect.objectContaining({
          type: { text: 'Acting practitioner' },
          who: { reference: 'Practitioner/practitioner-triage-nurse' },
        }),
      ],
    })
  })

  it('rejects evaluation Grants and sandbox-only operations when workspace.world_mode is live', async () => {
    const { password, runtime } = await createRuntime()
    runtime.database.driver.prepare(
      "UPDATE workspace SET world_mode = 'live' WHERE workspace_id = 'workspace-demo'",
    ).run()
    const cookie = await signIn(runtime, password)
    const headers = {
      'content-type': 'application/json',
      cookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const client = agentClientSchema.parse(await (await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Live world policy agent' }),
      headers: { ...headers, 'idempotency-key': 'live-world-client-1' },
      method: 'POST',
    })).json())

    const evalDenied = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        purpose: 'evaluation',
        ttlSeconds: 3_600,
      }),
      headers: { ...headers, 'idempotency-key': 'live-world-eval-1' },
      method: 'POST',
    })
    expect(evalDenied.status).toBe(403)
    expect(await parseApiError(evalDenied)).toMatchObject({
      error: { code: 'EVALUATION_GRANT_NOT_ALLOWED' },
    })

    const sandboxOpDenied = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['admin.authored-case-pack.read'],
        practitionerRoleId: 'practitioner-role-administrator',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...headers, 'idempotency-key': 'live-world-sandbox-op-1' },
      method: 'POST',
    })
    expect(sandboxOpDenied.status).toBe(403)
    expect(await parseApiError(sandboxOpDenied)).toMatchObject({
      error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
    })

    const liveAllowed = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3_600,
      }),
      headers: { ...headers, 'idempotency-key': 'live-world-assist-ok-1' },
      method: 'POST',
    })
    expect(liveAllowed.status).toBe(200)
    expect(agentCapabilityGrantSchema.parse(await liveAllowed.json()).purpose).toBe('assist')
  })

  it('validates GET /api/agent/v1/context without coupling token verification to the first allowlisted operation', async () => {
    const { password, runtime } = await createRuntime()
    const cookie = await signIn(runtime, password)
    const headers = {
      'content-type': 'application/json',
      cookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const client = agentClientSchema.parse(await (await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Decoupled context synthetic agent' }),
      headers: { ...headers, 'idempotency-key': 'context-decouple-client-1' },
      method: 'POST',
    })).json())
    const grant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['reference.diagnoses.search'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3_600,
      }),
      headers: { ...headers, 'idempotency-key': 'context-decouple-grant-1' },
      method: 'POST',
    })).json())

    // Inject an operation outside the doctor role that sorts before reference.diagnoses.search.
    runtime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('workspace-demo', 'epoch-1', ?, 'admin.authored-case-pack.read')
    `).run(grant.grantId)

    const contextResponse = await runtime.app.request('/api/agent/v1/context', {
      headers: { authorization: `Bearer ${grant.token}` },
    })
    expect(contextResponse.status).toBe(200)
    expect(agentCapabilityContextSchema.parse(await contextResponse.json())).toMatchObject({
      actor: {
        actorId: client.actorId,
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
      },
      grant: {
        grantId: grant.grantId,
        operationIds: ['admin.authored-case-pack.read', 'reference.diagnoses.search'],
        purpose: 'assist',
      },
    })
  })

  it('enforces the four-step gateway order (world -> allowlist -> identity/evaluation -> role) across sandbox and live workspace worlds', async () => {
    const sharedDir = await mkdtemp(join(tmpdir(), 'clinmesh-gateway-4step-'))
    const sharedDbPath = join(sharedDir, 'clinmesh.sqlite')
    let sandboxRuntime: Awaited<ReturnType<typeof createRuntime>>['runtime'] | undefined
    try {
    const sandboxHandle = await createRuntime(undefined, {
      autoCleanup: false,
      databasePath: sharedDbPath,
    })
    sandboxRuntime = sandboxHandle.runtime
    const { password } = sandboxHandle
    const [adminCookie, doctorCookie] = await Promise.all([
      signIn(sandboxRuntime, password, 'admin@demo.clinmesh.local'),
      signIn(sandboxRuntime, password, 'doctor@demo.clinmesh.local'),
    ])
    const adminMutationHeaders = {
      'content-type': 'application/json',
      cookie: adminCookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const client = agentClientSchema.parse(await (await sandboxRuntime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Gateway 4-step policy agent' }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'gw4-client-1' },
      method: 'POST',
    })).json())

    // 1. Grant issuance rejects command & draft writes for assist (explicit and default) with 403 OPERATION_IDENTITY_NOT_ALLOWED
    for (const [key, role, opId, purpose] of [
      ['gw4-assist-cmd-1', 'practitioner-role-registrar', 'patient.create', 'assist'],
      ['gw4-default-draft-1', 'practitioner-role-outpatient-doctor', 'encounter.diagnosis.draft.set', undefined],
    ] as const) {
      const res = await sandboxRuntime.app.request('/api/agent/v1/grants', {
        body: JSON.stringify({
          agentClientId: client.agentClientId,
          operationIds: [opId],
          practitionerRoleId: role,
          ...(purpose === undefined ? {} : { purpose }),
          ttlSeconds: 3_600,
        }),
        headers: { ...adminMutationHeaders, 'idempotency-key': key },
        method: 'POST',
      })
      expect(res.status, `${opId}`).toBe(403)
      expect(await parseApiError(res)).toMatchObject({
        error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      })
    }

    // 2. Grant issuance allows the sole registered command exception (sign.cancel) and preview writes on assist grants
    const cancelAssistGrant = agentCapabilityGrantSchema.parse(await (await sandboxRuntime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['encounter.clinical-document.sign.cancel'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'gw4-assist-cancel-1' },
      method: 'POST',
    })).json())
    expect(cancelAssistGrant.purpose).toBe('assist')
    expect(await sandboxRuntime.identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${cancelAssistGrant.token}` }),
      'encounter.clinical-document.sign.cancel',
    )).toMatchObject({
      actorId: client.actorId,
      agentGrantId: cancelAssistGrant.grantId,
      roleCode: 'outpatient-doctor',
    })

    const previewAssistGrant = agentCapabilityGrantSchema.parse(await (await sandboxRuntime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['payment.preview'],
        practitionerRoleId: 'practitioner-role-cashier',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'gw4-assist-preview-1' },
      method: 'POST',
    })).json())
    expect(previewAssistGrant.purpose).toBe('assist')

    // 3. Mint an evaluation grant for registrar patient.create and an assist grant for registrar patient.search
    const evalRegistrarGrant = agentCapabilityGrantSchema.parse(await (await sandboxRuntime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['patient.create'],
        practitionerRoleId: 'practitioner-role-registrar',
        purpose: 'evaluation',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'gw4-eval-registrar-1' },
      method: 'POST',
    })).json())

    const assistRegistrarGrant = agentCapabilityGrantSchema.parse(await (await sandboxRuntime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['patient.search'],
        practitionerRoleId: 'practitioner-role-registrar',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'gw4-assist-registrar-1' },
      method: 'POST',
    })).json())

    const assistCashierGrant = agentCapabilityGrantSchema.parse(await (await sandboxRuntime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['billing.queue.list'],
        practitionerRoleId: 'practitioner-role-cashier',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminMutationHeaders, 'idempotency-key': 'gw4-assist-cashier-1' },
      method: 'POST',
    })).json())

    const samplePatientPayload = JSON.stringify({
      expectedVersions: {},
      input: {
        birthDate: '1990-01-01',
        gender: 'male',
        identifier: 'SYN-GW4-PROBE-001',
        name: '合成探测患者',
      },
    })
    const sampleRegisterPayload = JSON.stringify({
      expectedVersions: { 'Patient/patient-1': '1' },
      input: {
        departmentId: 'department-general-medicine',
        locationId: 'location-outpatient',
        patientId: 'patient-1',
        visitDate: '2026-08-24',
        visitTypeId: 'visit-general',
      },
    })
    const sampleDiagnosisDraftPayload = JSON.stringify({
      expectedVersions: { 'Encounter/enc-1': '1' },
      input: {
        entries: [],
        expectedDraftVersion: 0,
      },
    })

    // Step 2 (allowlist) before Step 3 (identity) & Step 4 (role) in sandbox:
    // evaluation grant calling ungranted human-only write -> 403 OPERATION_NOT_ALLOWED
    const evalUngrantedWrite = await sandboxRuntime.app.request('/api/his/v1/registrations/actions/register', {
      body: sampleRegisterPayload,
      headers: {
        authorization: `Bearer ${evalRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-eval-ungranted-1',
      },
      method: 'POST',
    })
    expect(evalUngrantedWrite.status).toBe(403)
    expect(await parseApiError(evalUngrantedWrite)).toMatchObject({
      error: { code: 'OPERATION_NOT_ALLOWED' },
    })

    // assist grant calling ungranted write -> 403 OPERATION_NOT_ALLOWED (Step 2 before Step 3)
    const assistUngrantedWrite = await sandboxRuntime.app.request('/api/his/v1/patients', {
      body: samplePatientPayload,
      headers: {
        authorization: `Bearer ${assistRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-assist-ungranted-1',
      },
      method: 'POST',
    })
    expect(assistUngrantedWrite.status).toBe(403)
    expect(await parseApiError(assistUngrantedWrite)).toMatchObject({
      error: { code: 'OPERATION_NOT_ALLOWED' },
    })

    // Step 3 (identity) before Step 4 (role) in sandbox:
    // Inject legacy/pre-tightening command & draft writes into assist grant allowlists
    sandboxRuntime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES
        ('workspace-demo', 'epoch-1', ?, 'patient.create'),
        ('workspace-demo', 'epoch-1', ?, 'encounter.diagnosis.draft.set'),
        ('workspace-demo', 'epoch-1', ?, 'doctor.queue.list')
    `).run(assistRegistrarGrant.grantId, assistRegistrarGrant.grantId, assistCashierGrant.grantId)
    sandboxRuntime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('workspace-demo', 'epoch-1', ?, 'patient.create')
    `).run(assistCashierGrant.grantId)

    // Same-role assist grant with allowlisted command write -> 403 OPERATION_IDENTITY_NOT_ALLOWED
    const assistLegacyCmd = await sandboxRuntime.app.request('/api/his/v1/patients', {
      body: samplePatientPayload,
      headers: {
        authorization: `Bearer ${assistRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-assist-legacy-cmd-1',
      },
      method: 'POST',
    })
    expect(assistLegacyCmd.status).toBe(403)
    expect(await parseApiError(assistLegacyCmd)).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })

    // Wrong-role assist grant with allowlisted draft/command write -> STILL 403 OPERATION_IDENTITY_NOT_ALLOWED (Step 3 before Step 4)
    const assistLegacyDraft = await sandboxRuntime.app.request('/api/his/v1/encounters/enc-1/diagnosis/draft', {
      body: sampleDiagnosisDraftPayload,
      headers: {
        authorization: `Bearer ${assistRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-assist-legacy-draft-1',
      },
      method: 'PUT',
    })
    expect(assistLegacyDraft.status).toBe(403)
    expect(await parseApiError(assistLegacyDraft)).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })
    const assistWrongRoleCmd = await sandboxRuntime.app.request('/api/his/v1/patients', {
      body: samplePatientPayload,
      headers: {
        authorization: `Bearer ${assistCashierGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-assist-wrong-role-cmd-1',
      },
      method: 'POST',
    })
    expect(assistWrongRoleCmd.status).toBe(403)
    expect(await parseApiError(assistWrongRoleCmd)).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })

    // Step 4 (role) for agent grants when Steps 1-3 pass:
    // assist cashier grant with allowlisted agent-allowed read op belonging to outpatient-doctor -> 403 ROLE_NOT_ALLOWED
    const assistWrongRoleRead = await sandboxRuntime.app.request('/api/his/v1/doctor/queue', {
      headers: { authorization: `Bearer ${assistCashierGrant.token}` },
    })
    expect(assistWrongRoleRead.status).toBe(403)
    expect(await parseApiError(assistWrongRoleRead)).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // evaluation registrar grant with allowlisted human-only write op belonging to outpatient-doctor -> 403 ROLE_NOT_ALLOWED
    sandboxRuntime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('workspace-demo', 'epoch-1', ?, 'encounter.diagnosis.draft.set')
    `).run(evalRegistrarGrant.grantId)
    const evalWrongRoleWrite = await sandboxRuntime.app.request('/api/his/v1/encounters/enc-1/diagnosis/draft', {
      body: sampleDiagnosisDraftPayload,
      headers: {
        authorization: `Bearer ${evalRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-eval-wrong-role-write-1',
      },
      method: 'PUT',
    })
    expect(evalWrongRoleWrite.status).toBe(403)
    expect(await parseApiError(evalWrongRoleWrite)).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Evaluation grant in sandbox succeeds on allowlisted human-only write and traces agentGrantId
    const evalCreateKey = 'gw4-eval-create-patient-1'
    const evalCreated = await sandboxRuntime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1991-06-15',
          gender: 'male',
          identifier: 'SYN-GW4-EVAL-001',
          name: '合成四步网关评测患者',
        },
      }),
      headers: {
        authorization: `Bearer ${evalRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': evalCreateKey,
      },
      method: 'POST',
    })
    expect(evalCreated.status).toBe(200)
    const evalPatient = createPatientResponseSchema.parse(await evalCreated.json())
    const evalReceipt = commandReceiptLookupSchema.parse(await (await sandboxRuntime.app.request(
      `/api/his/v1/command-receipts?operationId=patient.create&idempotencyKey=${evalCreateKey}`,
      { headers: { authorization: `Bearer ${evalRegistrarGrant.token}` } },
    )).json())
    expect(evalReceipt.agentGrantId).toBe(evalRegistrarGrant.grantId)
    expect(new AuditQuery(sandboxRuntime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).find(event => event.auditId === evalPatient.auditId)).toMatchObject({
      actorId: client.actorId,
      agentGrantId: evalRegistrarGrant.grantId,
    })

    // Human Cookie in sandbox can read sandbox-only route
    expect((await sandboxRuntime.app.request('/api/sim/v1/synthetic-cases/authored-pack', {
      headers: { cookie: adminCookie },
    })).status).toBe(200)
    // Human Cookie with wrong role in sandbox gets Step 4 ROLE_NOT_ALLOWED
    const sandboxDoctorAdminRoute = await sandboxRuntime.app.request('/api/sim/v1/synthetic-cases/authored-pack', {
      headers: { cookie: doctorCookie },
    })
    expect(sandboxDoctorAdminRoute.status).toBe(403)
    expect(await parseApiError(sandboxDoctorAdminRoute)).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Flip persisted workspace.world_mode directly to 'live' (CreateClinMeshRuntimeOptions has no world override)
    sandboxRuntime.database.driver.prepare(
      "UPDATE workspace SET world_mode = 'live' WHERE workspace_id = 'workspace-demo'",
    ).run()
    const liveRuntime = sandboxRuntime
    const [liveAdminCookie, liveDoctorCookie, liveRegistrarCookie] = await Promise.all([
      signIn(liveRuntime, password, 'admin@demo.clinmesh.local'),
      signIn(liveRuntime, password, 'doctor@demo.clinmesh.local'),
      signIn(liveRuntime, password, 'registrar@demo.clinmesh.local'),
    ])
    const liveAdminHeaders = {
      'content-type': 'application/json',
      cookie: liveAdminCookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }

    // Step 1 (world) in live rejects sandbox-only operations for ALL actors (human admin, human wrong-role, agent ungranted)
    for (const [label, headers] of [
      ['human-admin', { cookie: liveAdminCookie }],
      ['human-wrong-role', { cookie: liveDoctorCookie }],
      ['agent-assist-ungranted', { authorization: `Bearer ${assistRegistrarGrant.token}` }],
    ] as const) {
      const worldDenied = await liveRuntime.app.request('/api/sim/v1/synthetic-cases/authored-pack', {
        headers,
      })
      expect(worldDenied.status, label).toBe(403)
      expect(await parseApiError(worldDenied), label).toMatchObject({
        error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
      })
    }

    // Human command-receipt lookup targeting sandbox-only operation in live also rejects at Step 1
    const liveReceiptWorldDenied = await liveRuntime.app.request(
      `/api/his/v1/command-receipts?operationId=admin.authored-case-pack.prepare&idempotencyKey=${evalCreateKey}`,
      { headers: { cookie: liveAdminCookie } },
    )
    expect(liveReceiptWorldDenied.status).toBe(403)
    expect(await parseApiError(liveReceiptWorldDenied)).toMatchObject({
      error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
    })

    // In live, assist grant issuance rejects live human-only writes with OPERATION_IDENTITY_NOT_ALLOWED
    const liveAssistWriteMint = await liveRuntime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['patient.create'],
        practitionerRoleId: 'practitioner-role-registrar',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...liveAdminHeaders, 'idempotency-key': 'gw4-live-assist-write-1' },
      method: 'POST',
    })
    expect(liveAssistWriteMint.status).toBe(403)
    expect(await parseApiError(liveAssistWriteMint)).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })

    // In live, assist grant issuance still accepts sign.cancel (sole command exception) and passes gateway checks
    const liveCancelMint = await liveRuntime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['encounter.clinical-document.sign.cancel'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...liveAdminHeaders, 'idempotency-key': 'gw4-live-assist-cancel-1' },
      method: 'POST',
    })
    expect(liveCancelMint.status).toBe(200)
    const liveCancelGrant = agentCapabilityGrantSchema.parse(await liveCancelMint.json())
    expect(await liveRuntime.identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${liveCancelGrant.token}` }),
      'encounter.clinical-document.sign.cancel',
    )).toMatchObject({
      actorId: client.actorId,
      agentGrantId: liveCancelGrant.grantId,
      roleCode: 'outpatient-doctor',
    })

    // In live, assist grant with allowlisted command & draft writes are rejected at Step 3 with 403 OPERATION_IDENTITY_NOT_ALLOWED
    const liveAssistCmdDenied = await liveRuntime.app.request('/api/his/v1/patients', {
      body: samplePatientPayload,
      headers: {
        authorization: `Bearer ${assistRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-live-assist-cmd-1',
      },
      method: 'POST',
    })
    expect(liveAssistCmdDenied.status).toBe(403)
    expect(await parseApiError(liveAssistCmdDenied)).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })

    const liveAssistDraftDenied = await liveRuntime.app.request('/api/his/v1/encounters/enc-1/diagnosis/draft', {
      body: sampleDiagnosisDraftPayload,
      headers: {
        authorization: `Bearer ${assistRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-live-assist-draft-1',
      },
      method: 'PUT',
    })
    expect(liveAssistDraftDenied.status).toBe(403)
    expect(await parseApiError(liveAssistDraftDenied)).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })

    // In live, Bearer resolveReceiptActor checks target operation world before command.receipt.get allowlist,
    // then enforces allowlist, identity, and invalidated evaluation token consistently
    const liveBearerReceiptWorldDeniedNoReceiptOp = await liveRuntime.app.request(
      `/api/his/v1/command-receipts?operationId=admin.authored-case-pack.prepare&idempotencyKey=${evalCreateKey}`,
      { headers: { authorization: `Bearer ${assistRegistrarGrant.token}` } },
    )
    expect(liveBearerReceiptWorldDeniedNoReceiptOp.status).toBe(403)
    expect(await parseApiError(liveBearerReceiptWorldDeniedNoReceiptOp)).toMatchObject({
      error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
    })

    const liveBearerReceiptWorldDenied = await liveRuntime.app.request(
      `/api/his/v1/command-receipts?operationId=admin.authored-case-pack.prepare&idempotencyKey=${evalCreateKey}`,
      { headers: { authorization: `Bearer ${liveCancelGrant.token}` } },
    )
    expect(liveBearerReceiptWorldDenied.status).toBe(403)
    expect(await parseApiError(liveBearerReceiptWorldDenied)).toMatchObject({
      error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
    })

    const liveBearerReceiptAllowlistDenied = await liveRuntime.app.request(
      `/api/his/v1/command-receipts?operationId=patient.create&idempotencyKey=${evalCreateKey}`,
      { headers: { authorization: `Bearer ${liveCancelGrant.token}` } },
    )
    expect(liveBearerReceiptAllowlistDenied.status).toBe(403)
    expect(await parseApiError(liveBearerReceiptAllowlistDenied)).toMatchObject({
      error: { code: 'OPERATION_NOT_ALLOWED' },
    })

    liveRuntime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('workspace-demo', 'epoch-1', ?, 'patient.create')
    `).run(liveCancelGrant.grantId)
    const liveBearerReceiptIdentityDenied = await liveRuntime.app.request(
      `/api/his/v1/command-receipts?operationId=patient.create&idempotencyKey=${evalCreateKey}`,
      { headers: { authorization: `Bearer ${liveCancelGrant.token}` } },
    )
    expect(liveBearerReceiptIdentityDenied.status).toBe(403)
    expect(await parseApiError(liveBearerReceiptIdentityDenied)).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })

    const liveEvalReceiptDenied = await liveRuntime.app.request(
      `/api/his/v1/command-receipts?operationId=patient.create&idempotencyKey=${evalCreateKey}`,
      { headers: { authorization: `Bearer ${evalRegistrarGrant.token}` } },
    )
    expect(liveEvalReceiptDenied.status).toBe(401)
    expect(await parseApiError(liveEvalReceiptDenied)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })

    // In live, assist grant with allowlisted cross-role read is rejected at Step 4 with 403 ROLE_NOT_ALLOWED
    const liveAssistWrongRole = await liveRuntime.app.request('/api/his/v1/doctor/queue', {
      headers: { authorization: `Bearer ${assistCashierGrant.token}` },
    })
    expect(liveAssistWrongRole.status).toBe(403)
    expect(await parseApiError(liveAssistWrongRole)).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // In live, pre-existing sandbox evaluation grant is invalidated (401 AGENT_TOKEN_INVALID) and cannot invoke human-only writes
    const liveEvalWrite = await liveRuntime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1992-07-16',
          gender: 'female',
          identifier: 'SYN-GW4-LIVE-EVAL-001',
          name: '合成正式世界拒绝评测患者',
        },
      }),
      headers: {
        authorization: `Bearer ${evalRegistrarGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'gw4-live-eval-write-1',
      },
      method: 'POST',
    })
    expect(liveEvalWrite.status).toBe(401)
    expect(await parseApiError(liveEvalWrite)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })

    // Human Cookie in live continues to succeed on live human-only writes
    const liveHumanCreate = await liveRuntime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1993-08-17',
          gender: 'female',
          identifier: 'SYN-GW4-LIVE-HUMAN-001',
          name: '合成正式世界人工建档患者',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: liveRegistrarCookie,
        'idempotency-key': 'gw4-live-human-create-1',
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(liveHumanCreate.status).toBe(200)
    } finally {
      await sandboxRuntime?.close()
      await rm(sharedDir, { force: true, recursive: true })
    }
  }, 30_000)

  it('reads real workspace.world_mode from SQLite (without currentWorld override) for context endpoints and gateway enforcement', async () => {
    const { password, runtime } = await createRuntime()
    const [adminCookie, registrarCookie] = await Promise.all([
      signIn(runtime, password, 'admin@demo.clinmesh.local'),
      signIn(runtime, password, 'registrar@demo.clinmesh.local'),
    ])
    const adminHeaders = {
      'content-type': 'application/json',
      cookie: adminCookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }
    const client = agentClientSchema.parse(await (await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Real workspace world mode test agent' }),
      headers: { ...adminHeaders, 'idempotency-key': 'db-world-client-1' },
      method: 'POST',
    })).json())

    const assistGrant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['admin.authored-case-pack.read'],
        practitionerRoleId: 'practitioner-role-administrator',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminHeaders, 'idempotency-key': 'db-world-assist-grant-1' },
      method: 'POST',
    })).json())

    const assistRegistrarGrant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['patient.search'],
        practitionerRoleId: 'practitioner-role-registrar',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminHeaders, 'idempotency-key': 'db-world-assist-reg-grant-1' },
      method: 'POST',
    })).json())

    const evalGrant = agentCapabilityGrantSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['patient.create', 'patient.search'],
        practitionerRoleId: 'practitioner-role-registrar',
        purpose: 'evaluation',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminHeaders, 'idempotency-key': 'db-world-eval-grant-1' },
      method: 'POST',
    })).json())

    // In sandbox DB: context endpoints expose worldMode = 'sandbox' and agent purpose; sandbox-only route succeeds
    expect(sessionContextSchema.parse(await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json()).worldMode).toBe('sandbox')

    expect(agentCapabilityContextSchema.parse(await (await runtime.app.request('/api/agent/v1/context', {
      headers: { authorization: `Bearer ${assistGrant.token}` },
    })).json())).toMatchObject({
      grant: { purpose: 'assist' },
      purpose: 'assist',
      worldMode: 'sandbox',
    })

    expect(agentCapabilityContextSchema.parse(await (await runtime.app.request('/api/agent/v1/context', {
      headers: { authorization: `Bearer ${evalGrant.token}` },
    })).json())).toMatchObject({
      grant: { purpose: 'evaluation' },
      purpose: 'evaluation',
      worldMode: 'sandbox',
    })

    expect((await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack', {
      headers: { authorization: `Bearer ${assistGrant.token}` },
    })).status).toBe(200)

    // Switch workspace.world_mode in SQLite directly to 'live' (NO currentWorld injection!)
    runtime.database.driver.prepare(
      "UPDATE workspace SET world_mode = 'live' WHERE workspace_id = 'workspace-demo'",
    ).run()

    // Context endpoints immediately reflect real workspace.world_mode = 'live'
    expect(sessionContextSchema.parse(await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json()).worldMode).toBe('live')

    expect(agentCapabilityContextSchema.parse(await (await runtime.app.request('/api/agent/v1/context', {
      headers: { authorization: `Bearer ${assistGrant.token}` },
    })).json())).toMatchObject({
      grant: { purpose: 'assist' },
      purpose: 'assist',
      worldMode: 'live',
    })

    // Pre-existing evaluation grant is invalidated by real workspace.world_mode = 'live'
    const liveEvalContext = await runtime.app.request('/api/agent/v1/context', {
      headers: { authorization: `Bearer ${evalGrant.token}` },
    })
    expect(liveEvalContext.status).toBe(401)
    expect(await parseApiError(liveEvalContext)).toMatchObject({
      error: { code: 'AGENT_TOKEN_INVALID' },
    })

    const liveGrantList = agentCapabilityGrantListSchema.parse(await (await runtime.app.request('/api/agent/v1/grants', {
      headers: { cookie: adminCookie },
    })).json())
    expect(liveGrantList.items.find(item => item.grantId === evalGrant.grantId)).toMatchObject({
      grantId: evalGrant.grantId,
      purpose: 'evaluation',
      status: 'invalidated',
    })
    expect(liveGrantList.items.find(item => item.grantId === assistGrant.grantId)).toMatchObject({
      grantId: assistGrant.grantId,
      purpose: 'assist',
      status: 'active',
    })

    // Server gateway rejects sandbox-only routes AND command-receipt lookups targeting sandbox-only ops for BOTH human Cookie and assist Bearer token
    for (const [label, headers] of [
      ['human-admin', { cookie: adminCookie }],
      ['agent-assist', { authorization: `Bearer ${assistGrant.token}` }],
    ] as const) {
      const denied = await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack', { headers })
      expect(denied.status, label).toBe(403)
      expect(await parseApiError(denied), label).toMatchObject({
        error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
      })

      const receiptDenied = await runtime.app.request(
        '/api/his/v1/command-receipts?operationId=admin.authored-case-pack.prepare&idempotencyKey=db-world-receipt-key-1',
        { headers },
      )
      expect(receiptDenied.status, `${label}-receipt`).toBe(403)
      expect(await parseApiError(receiptDenied), `${label}-receipt`).toMatchObject({
        error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
      })
    }

    // Grant issuance enforces real workspace.world_mode = 'live'
    const liveEvalMint = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['patient.search'],
        practitionerRoleId: 'practitioner-role-registrar',
        purpose: 'evaluation',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminHeaders, 'idempotency-key': 'db-world-live-eval-mint-1' },
      method: 'POST',
    })
    expect(liveEvalMint.status).toBe(403)
    expect(await parseApiError(liveEvalMint)).toMatchObject({
      error: { code: 'EVALUATION_GRANT_NOT_ALLOWED' },
    })

    const liveSandboxOpMint = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['admin.authored-case-pack.read'],
        practitionerRoleId: 'practitioner-role-administrator',
        purpose: 'assist',
        ttlSeconds: 3_600,
      }),
      headers: { ...adminHeaders, 'idempotency-key': 'db-world-live-sandbox-op-mint-1' },
      method: 'POST',
    })
    expect(liveSandboxOpMint.status).toBe(403)
    expect(await parseApiError(liveSandboxOpMint)).toMatchObject({
      error: { code: 'OPERATION_WORLD_NOT_ALLOWED' },
    })

    // Live-allowed assist read and human write continue to succeed against real workspace.world_mode = 'live'
    expect((await runtime.app.request('/api/his/v1/patients?query=SYN', {
      headers: { authorization: `Bearer ${assistRegistrarGrant.token}` },
    })).status).toBe(200)

    const liveHumanCreate = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1990-01-12',
          gender: 'male',
          identifier: 'SYN-DB-WORLD-LIVE-001',
          name: '合成真实库正式世界患者',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': 'db-world-live-human-create-1',
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(liveHumanCreate.status).toBe(200)
  })
})
