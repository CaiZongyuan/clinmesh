import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  getHisOperation,
  listHisOperations,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
import { CommandExecutor, WorkspaceRepository } from '../src/kernel/index.ts'
import {
  IdentityError,
  IdentityService,
  assertOperationGatewayPolicy,
} from '../src/modules/identity/index.ts'
import {
  FAST_TEST_PASSWORD_HASHER,
  createTestClinMeshRuntime,
} from './fixtures/test-runtime.ts'

function withModifiedOperations(
  patches: Readonly<Record<string, Partial<Pick<HisOperationDefinition, 'identities' | 'roles' | 'worlds'>>>>,
): HisOperationDefinition[] {
  const matched = new Set<string>()
  const next = listHisOperations().map((operation) => {
    const patch = patches[operation.id]
    if (patch === undefined) return operation
    matched.add(operation.id)
    return {
      ...operation,
      ...patch,
    }
  })
  for (const operationId of Object.keys(patches)) {
    if (!matched.has(operationId)) {
      throw new Error(`Expected operation in catalog: ${operationId}`)
    }
  }
  return next
}

function expectIdentityError(code: string, status: 401 | 403 | 404) {
  return (error: unknown) => (
    error instanceof IdentityError
    && error.code === code
    && error.status === status
  )
}

describe('IdentityService evaluation grant policy, context decoupling, and task re-authorization', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map(cleanup => cleanup()))
  })

  async function createHarness(options: {
    readonly currentWorld?: HisOperationWorld
    readonly operations?: readonly HisOperationDefinition[]
  } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-identity-eval-grant-'))
    const password = 'synthetic-identity-eval-grant-password'
    const authBaseUrl = 'http://localhost'
    const authSecret = 'synthetic-identity-eval-grant-secret-32'
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl,
      authSecret,
      cursorSecret: 'synthetic-identity-eval-grant-cursor-32',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(async () => {
      await runtime.close()
      await rm(directory, { force: true, recursive: true })
    })
    const commands = new CommandExecutor(runtime.database, runtime.fhir)
    const buildIdentity = (overrides: {
      readonly currentWorld?: HisOperationWorld
      readonly operations?: readonly HisOperationDefinition[]
    } = {}) => new IdentityService(runtime.database, {
      authBaseUrl,
      authSecret,
      commands,
      ...(overrides.currentWorld === undefined ? {} : { currentWorld: overrides.currentWorld }),
      ...(overrides.operations === undefined ? {} : { operations: overrides.operations }),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })
    const identity = buildIdentity(options)

    const signIn = async (email: string) => {
      const response = await identity.handle(new Request('http://localhost/api/auth/sign-in/email', {
        body: JSON.stringify({ email, password }),
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        method: 'POST',
      }))
      expect(response.status).toBe(200)
      return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    }

    const adminCookie = await signIn('admin@demo.clinmesh.local')
    const adminHeaders = new Headers({
      cookie: adminCookie,
      origin: 'http://localhost',
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
    })
    const client = await identity.createAgentClient(
      adminHeaders,
      { name: 'Evaluation grant test agent' },
      'eval-grant-client-1',
    )

    return {
      adminHeaders,
      buildIdentity,
      client,
      identity,
      runtime,
      signIn,
    }
  }

  it('enforces purpose, world, and operation identity rules when issuing Agent Grants', async () => {
    const humanOnlyCatalog = withModifiedOperations({
      'encounter.diagnosis.draft.set': { identities: ['human'] },
      'patient.create': { identities: ['system'] },
    })
    const { adminHeaders, buildIdentity, client, identity } = await createHarness({
      currentWorld: 'sandbox',
      operations: humanOnlyCatalog,
    })

    // assist grant rejects human-only operations with 403 OPERATION_IDENTITY_NOT_ALLOWED
    await expect(identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.diagnosis.draft.set'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'assist',
      ttlSeconds: 3_600,
    }, 'grant-assist-human-only-1')).rejects.toSatisfy(
      expectIdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 403),
    )

    // default purpose (omitted) also behaves as assist and rejects human-only operations
    await expect(identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.diagnosis.draft.set'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      ttlSeconds: 3_600,
    }, 'grant-default-human-only-1')).rejects.toSatisfy(
      expectIdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 403),
    )

    // evaluation grant in sandbox allows human-only operations
    const evalGrant = await identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.diagnosis.draft.set'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, 'grant-eval-human-only-1')
    expect(evalGrant.purpose).toBe('evaluation')
    expect(await identity.getAgentGrant(adminHeaders, evalGrant.grantId)).toMatchObject({
      grantId: evalGrant.grantId,
      purpose: 'evaluation',
      status: 'active',
    })

    // evaluation grant in sandbox still rejects system-only operations
    await expect(identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['patient.create'],
      practitionerRoleId: 'practitioner-role-registrar',
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, 'grant-eval-system-only-1')).rejects.toSatisfy(
      expectIdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 403),
    )

    // live world rejects evaluation grant issuance and sandbox-only operations
    const liveIdentity = buildIdentity({
      currentWorld: 'live',
      operations: humanOnlyCatalog,
    })
    await expect(liveIdentity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['reference.diagnoses.search'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, 'grant-live-eval-1')).rejects.toSatisfy(
      expectIdentityError('EVALUATION_GRANT_NOT_ALLOWED', 403),
    )
    await expect(liveIdentity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.consultation.ask'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'assist',
      ttlSeconds: 3_600,
    }, 'grant-live-sandbox-op-1')).rejects.toSatisfy(
      expectIdentityError('OPERATION_WORLD_NOT_ALLOWED', 403),
    )
  })

  it('decouples /api/agent/v1/context token validation from the first operation in the allowlist', async () => {
    const customCatalog = withModifiedOperations({
      'encounter.diagnosis.draft.set': { identities: ['human'] },
    })
    const { adminHeaders, buildIdentity, client, identity, runtime } = await createHarness({
      currentWorld: 'sandbox',
      operations: customCatalog,
    })

    const evalGrant = await identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.diagnosis.draft.set'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, 'grant-context-decouple-1')

    // Even if the first operation in agent_grant_operation is not callable by the grant's role,
    // resolveAgentCapabilityContext must validate token lifecycle without probing operationIds[0].
    runtime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('workspace-demo', 'epoch-1', ?, 'admin.authored-case-pack.read')
    `).run(evalGrant.grantId)

    const context = await identity.resolveAgentCapabilityContext(new Headers({
      authorization: `Bearer ${evalGrant.token}`,
    }))
    expect(context).toMatchObject({
      actor: {
        actorId: client.actorId,
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        roleCode: 'outpatient-doctor',
      },
      agent: {
        agentClientId: client.agentClientId,
        name: 'Evaluation grant test agent',
      },
      grant: {
        grantId: evalGrant.grantId,
        operationIds: [
          'admin.authored-case-pack.read',
          'command.receipt.get',
          'encounter.diagnosis.draft.set',
        ],
        purpose: 'evaluation',
      },
      purpose: 'evaluation',
      worldMode: 'sandbox',
    })

    // Also succeeds when the server runs in live and operationIds[0] is sandbox-only on an assist grant
    const assistGrant = await identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['admin.authored-case-pack.read', 'reference.diagnoses.search'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
      ttlSeconds: 3_600,
    }, 'grant-context-live-sandbox-first-1')
    const liveIdentity = buildIdentity({
      currentWorld: 'live',
      operations: customCatalog,
    })
    const liveContext = await liveIdentity.resolveAgentCapabilityContext(new Headers({
      authorization: `Bearer ${assistGrant.token}`,
    }))
    expect(liveContext).toMatchObject({
      grant: {
        grantId: assistGrant.grantId,
        purpose: 'assist',
      },
      purpose: 'assist',
      worldMode: 'live',
    })

    // An evaluation grant created in sandbox is reported as invalidated in live and rejected by /context
    expect(await liveIdentity.getAgentGrant(adminHeaders, evalGrant.grantId)).toMatchObject({
      grantId: evalGrant.grantId,
      purpose: 'evaluation',
      status: 'invalidated',
    })
    await expect(liveIdentity.resolveAgentCapabilityContext(new Headers({
      authorization: `Bearer ${evalGrant.token}`,
    }))).rejects.toSatisfy(
      expectIdentityError('AGENT_TOKEN_INVALID', 401),
    )
  })

  it('aligns async task re-authorization (isActorContextAuthorized) with grant purpose and current world', async () => {
    const customCatalog = withModifiedOperations({
      'encounter.consultation.ask': { identities: ['agent', 'human'] },
    })
    const { adminHeaders, buildIdentity, client, identity, runtime, signIn } = await createHarness({
      currentWorld: 'sandbox',
      operations: customCatalog,
    })

    const evalGrant = await identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.diagnosis.draft.set', 'reference.diagnoses.search'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, 'grant-async-eval-1')
    const assistGrant = await identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.consultation.ask', 'reference.diagnoses.search'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'assist',
      ttlSeconds: 3_600,
    }, 'grant-async-assist-1')

    // Simulate a legacy assist grant row that still holds a now human-only operation in agent_grant_operation
    runtime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('workspace-demo', 'epoch-1', ?, 'encounter.diagnosis.draft.set')
    `).run(assistGrant.grantId)

    const evalActor = await identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${evalGrant.token}` }),
      'reference.diagnoses.search',
    )
    const assistActor = await identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${assistGrant.token}` }),
      'reference.diagnoses.search',
    )
    const doctorCookie = await signIn('doctor@demo.clinmesh.local')
    const doctorActor = (await identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor

    // In sandbox:
    // - evaluation grant is authorized for human-only operation
    expect(identity.modelTaskContextStatus(evalActor, ['encounter.diagnosis.draft.set'])).toBe('active')
    // - assist grant is NOT authorized for human-only operation
    expect(identity.modelTaskContextStatus(assistActor, ['encounter.diagnosis.draft.set'])).toBe('inactive')
    // - assist grant IS authorized for agent-allowed sandbox operation (including commandOperation alias)
    expect(identity.modelTaskContextStatus(assistActor, ['consultation.ask-question'])).toBe('active')
    expect(identity.modelTaskContextStatus(assistActor, ['reference.diagnoses.search'])).toBe('active')
    // - human doctor IS authorized for sandbox consultation operation
    expect(identity.modelTaskContextStatus(doctorActor, ['consultation.ask-question'])).toBe('active')
    // - unknown non-catalog operation IDs fail closed for both human and agent actors
    expect(identity.modelTaskContextStatus(doctorActor, ['unknown.nonexistent.operation'])).toBe('inactive')
    expect(identity.modelTaskContextStatus(evalActor, ['unknown.nonexistent.operation'])).toBe('inactive')
    expect(identity.modelTaskContextStatus(assistActor, ['unknown.nonexistent.operation'])).toBe('inactive')
    // - empty operations list remains active for internal non-catalog human tasks, inactive for agents
    expect(identity.modelTaskContextStatus(doctorActor)).toBe('active')
    expect(identity.modelTaskContextStatus(evalActor)).toBe('inactive')
    expect(identity.modelTaskContextStatus(assistActor)).toBe('inactive')

    // In live:
    const liveIdentity = buildIdentity({
      currentWorld: 'live',
      operations: customCatalog,
    })
    // - evaluation grant is never active in live (even for live + agent operations)
    expect(liveIdentity.modelTaskContextStatus(evalActor, ['reference.diagnoses.search'])).toBe('inactive')
    expect(liveIdentity.modelTaskContextStatus(evalActor, ['encounter.diagnosis.draft.set'])).toBe('inactive')
    // - assist grant is inactive for sandbox-only operation in live, active for live operation
    expect(liveIdentity.modelTaskContextStatus(assistActor, ['encounter.consultation.ask'])).toBe('inactive')
    expect(liveIdentity.modelTaskContextStatus(assistActor, ['consultation.ask-question'])).toBe('inactive')
    expect(liveIdentity.modelTaskContextStatus(assistActor, ['reference.diagnoses.search'])).toBe('active')
    // - human doctor is inactive for sandbox-only operation in live, active for live operations
    expect(liveIdentity.modelTaskContextStatus(doctorActor, ['encounter.consultation.ask'])).toBe('inactive')
    expect(liveIdentity.modelTaskContextStatus(doctorActor, ['consultation.ask-question'])).toBe('inactive')
    expect(liveIdentity.modelTaskContextStatus(doctorActor, ['reference.diagnoses.search'])).toBe('active')
    expect(liveIdentity.doctorTaskContextStatus(doctorActor)).toBe('active')

    // System actors in workspace_actor safely evaluate as inactive without throwing ZodError
    runtime.database.driver.prepare(`
      INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
      VALUES ('workspace-demo', 'actor-system-worker', 'system', 'active', '2026-12-07T00:00:00.000Z')
    `).run()
    expect(identity.modelTaskContextStatus({
      ...doctorActor,
      actorId: 'actor-system-worker',
    }, ['reference.diagnoses.search'])).toBe('inactive')
  })

  it('rejects human Cookie and evaluation Agent requests to system-only operations at Step 3 before Step 4 role checks', async () => {
    const systemOnlyCatalog = withModifiedOperations({
      'patient.create': { identities: ['system'] },
    })
    const { adminHeaders, client, identity, runtime, signIn } = await createHarness({
      currentWorld: 'sandbox',
      operations: systemOnlyCatalog,
    })
    const [registrarCookie, doctorCookie] = await Promise.all([
      signIn('registrar@demo.clinmesh.local'),
      signIn('doctor@demo.clinmesh.local'),
    ])

    // Matching-role human Cookie -> 403 OPERATION_IDENTITY_NOT_ALLOWED
    await expect(
      identity.resolveActorContext(new Headers({
        cookie: registrarCookie,
        'x-clinmesh-practitioner-role': 'practitioner-role-registrar',
      }), 'patient.create'),
    ).rejects.toSatisfy(expectIdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 403))

    // Wrong-role human Cookie -> STILL 403 OPERATION_IDENTITY_NOT_ALLOWED (Step 3 precedes Step 4 Role)
    await expect(
      identity.resolveActorContext(new Headers({
        cookie: doctorCookie,
        'x-clinmesh-practitioner-role': 'practitioner-role-outpatient-doctor',
      }), 'patient.create'),
    ).rejects.toSatisfy(expectIdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 403))

    // Evaluation Agent with injected system-only allowlist row -> 403 OPERATION_IDENTITY_NOT_ALLOWED
    const evalGrant = await identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['patient.search'],
      practitionerRoleId: 'practitioner-role-registrar',
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, 'grant-eval-sys-step3-1')
    runtime.database.driver.prepare(`
      INSERT INTO agent_grant_operation (workspace_id, epoch, grant_id, operation_id)
      VALUES ('workspace-demo', 'epoch-1', ?, 'patient.create')
    `).run(evalGrant.grantId)
    await expect(
      identity.resolveActorContext(
        new Headers({ authorization: `Bearer ${evalGrant.token}` }),
        'patient.create',
      ),
    ).rejects.toSatisfy(expectIdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 403))
  })

  it('rejects evaluation purpose in live world directly inside assertOperationGatewayPolicy for defense in depth', () => {
    for (const operationId of ['patient.create', 'patient.search'] as const) {
      const operation = getHisOperation(operationId)
      let caught: unknown
      try {
        assertOperationGatewayPolicy({
          actorKind: 'agent',
          currentWorld: 'live',
          grantPurpose: 'evaluation',
          isAllowlisted: () => true,
          operation,
          roleCode: 'registrar',
        })
      } catch (error) {
        caught = error
      }
      expect(expectIdentityError('OPERATION_IDENTITY_NOT_ALLOWED', 403)(caught), operationId).toBe(true)
    }
  })

  it('reads workspace.world_mode directly from SQLite when currentWorld option is omitted', async () => {
    const { adminHeaders, buildIdentity, client, runtime, signIn } = await createHarness()
    const dbBackedIdentity = buildIdentity()
    const doctorCookie = await signIn('doctor@demo.clinmesh.local')

    const evalGrant = await dbBackedIdentity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['encounter.diagnosis.draft.set', 'reference.diagnoses.search'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'evaluation',
      ttlSeconds: 3_600,
    }, 'db-backed-eval-grant-1')
    const assistGrant = await dbBackedIdentity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId,
      operationIds: ['admin.authored-case-pack.read', 'reference.diagnoses.search'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
      ttlSeconds: 3_600,
    }, 'db-backed-assist-grant-1')

    const evalActor = await dbBackedIdentity.resolveActorContext(
      new Headers({ authorization: `Bearer ${evalGrant.token}` }),
      'reference.diagnoses.search',
    )
    const doctorSessionSandbox = await dbBackedIdentity.resolveSessionContext(new Headers({ cookie: doctorCookie }))
    expect(doctorSessionSandbox.worldMode).toBe('sandbox')
    expect(dbBackedIdentity.modelTaskContextStatus(evalActor, ['encounter.diagnosis.draft.set'])).toBe('active')

    runtime.database.driver.prepare(
      "UPDATE workspace SET world_mode = 'live' WHERE workspace_id = 'workspace-demo'",
    ).run()

    const doctorSessionLive = await dbBackedIdentity.resolveSessionContext(new Headers({ cookie: doctorCookie }))
    expect(doctorSessionLive.worldMode).toBe('live')
    expect(dbBackedIdentity.modelTaskContextStatus(evalActor, ['encounter.diagnosis.draft.set'])).toBe('inactive')

    const liveAssistContext = await dbBackedIdentity.resolveAgentCapabilityContext(new Headers({
      authorization: `Bearer ${assistGrant.token}`,
    }))
    expect(liveAssistContext).toMatchObject({
      grant: { grantId: assistGrant.grantId, purpose: 'assist' },
      purpose: 'assist',
      worldMode: 'live',
    })

    await expect(dbBackedIdentity.resolveActorContext(
      new Headers({ authorization: `Bearer ${assistGrant.token}` }),
      'admin.authored-case-pack.read',
    )).rejects.toSatisfy(expectIdentityError('OPERATION_WORLD_NOT_ALLOWED', 403))

    await expect(dbBackedIdentity.resolveActorContext(
      adminHeaders,
      'admin.authored-case-pack.read',
    )).rejects.toSatisfy(expectIdentityError('OPERATION_WORLD_NOT_ALLOWED', 403))

    await expect(dbBackedIdentity.resolveAgentCapabilityContext(new Headers({
      authorization: `Bearer ${evalGrant.token}`,
    }))).rejects.toSatisfy(expectIdentityError('AGENT_TOKEN_INVALID', 401))
  })

  it('falls back to sandbox worldMode on pre-0135 SQLite schemas missing workspace.world_mode in resolveWorkspaceRoleResources and resolveSessionContext', async () => {
    const { buildIdentity, runtime, signIn } = await createHarness()
    const dbBackedIdentity = buildIdentity()
    const doctorCookie = await signIn('doctor@demo.clinmesh.local')

    // Simulate a pre-0135 database whose `workspace` table lacks the `world_mode` column
    runtime.database.driver.exec('ALTER TABLE workspace DROP COLUMN world_mode')

    const workspaces = new WorkspaceRepository(runtime.database)
    const resolvedRoles = workspaces.resolveWorkspaceRoleResources('workspace-demo', {
      locationIds: ['location-outpatient-doctor'],
      practitionerIds: ['practitioner-outpatient-doctor'],
      practitionerRoleIds: ['practitioner-role-outpatient-doctor'],
    })
    expect(resolvedRoles).toBeDefined()
    expect(resolvedRoles?.worldMode).toBe('sandbox')
    expect(resolvedRoles?.epoch).toBe('epoch-1')

    const session = await dbBackedIdentity.resolveSessionContext(new Headers({ cookie: doctorCookie }))
    expect(session.worldMode).toBe('sandbox')
    expect(session.actor.roleCode).toBe('outpatient-doctor')
  })
})
