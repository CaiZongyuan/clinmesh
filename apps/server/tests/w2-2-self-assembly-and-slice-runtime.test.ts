import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentCapabilitiesManifestSchema } from '@clinmesh/contracts/agent-capabilities'
import { registrationCatalogSchema } from '@clinmesh/contracts/his'
import { activeHisOperationsResponseSchema, hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { LEGACY_WORLD_IMPORT_ALLOWLIST } from '../../../scripts/verify/verify-package-boundaries.ts'
import { verifyRepositoryPackageBoundaries } from './fixtures/package-boundaries.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import {
  CommandExecutor,
  DEFAULT_AI_TIMEOUT_MS,
  ModuleDisabledError,
  ModuleGraphError,
  ModuleHost,
  OUTBOX_LEASE_BUFFER_MS,
  OptionalModuleLoader,
  computeOutboxLeaseDurationMs,
  computeRecommendationTimeoutMs,
  createDefaultRuntimeAssemblyProfile,
  getUnderlyingCapabilityPort,
  isCapabilityPortInstrumented,
  type ModuleDefinition,
  type OutboxHandlerInput,
} from '../src/kernel/index.ts'
import {
  AGENT_OUTPUT_TELEMETRY_PORT,
  AGENT_RUNTIME_PORT,
  type AgentOutputTelemetryEvent,
  type AgentOutputTelemetryPort,
} from '../src/modules/agent-runtime/index.ts'
import { BILLING_PORT } from '../src/modules/billing/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  type ExternalEvidenceSourcePort,
  type PrivateClinicalOperatorsPort,
} from '../src/modules/clinical-evidence/index.ts'
import { CANONICAL_MODULE_CATALOG } from '../src/modules/data-governance/index.ts'
import { DIAGNOSTIC_SIMULATION_RESOLVER_PORT } from '../src/modules/diagnostics/index.ts'
import { OUTPATIENT_PORT, PATIENT_PERSONA_RESPONDER_PORT } from '../src/modules/outpatient/index.ts'
import {
  createClinMeshServerRuntime as createRawClinMeshServerRuntime,
  type ClinMeshSliceRuntime,
} from '../src/runtime.ts'
import {
  createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime,
  withTestPractitionerRoleClient,
} from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const createClinMeshServerRuntime: typeof createRawClinMeshServerRuntime = async options =>
  withTestPractitionerRoleClient(await createRawClinMeshServerRuntime(options))

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))
const REPO_ROOT = resolve(SERVER_SRC_DIR, '../../..')
const TEST_AUTH_SECRET = 'w2-2-slice-auth-secret-minimum-32-chars'
const TEST_CURSOR_SECRET = 'w2-2-slice-cursor-secret-minimum-32-chars'
const TEST_PASSWORD = 'W2-2-Slice-Password-2026!'

async function signInSlice(
  runtime: Pick<ClinMeshSliceRuntime, 'app'>,
  email: string,
  password = TEST_PASSWORD,
): Promise<string> {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    body: JSON.stringify({ email, password }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return response.headers.get('set-cookie')!.split(';', 1)[0]!
}

function assertAuditChainIntact(runtime: Pick<ClinMeshSliceRuntime, 'database'>, workspaceId = 'workspace-demo', epoch = 'epoch-1') {
  const rows = runtime.database.driver.prepare(`
    SELECT sequence, previous_hash, current_hash, operation
    FROM audit_log
    WHERE workspace_id = ? AND epoch = ?
    ORDER BY sequence ASC
  `).all(workspaceId, epoch) as Array<{
    sequence: number
    previous_hash: string
    current_hash: string
    operation: string
  }>
  const head = runtime.database.driver.prepare(`
    SELECT sequence, hash FROM audit_head WHERE workspace_id = ? AND epoch = ?
  `).get(workspaceId, epoch) as { sequence: number; hash: string } | undefined

  expect(head).toBeDefined()
  let expectedPrev = '0'.repeat(64)
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    expect(row.sequence).toBe(index + 1)
    expect(row.previous_hash).toBe(expectedPrev)
    expectedPrev = row.current_hash
  }
  expect(head!.sequence).toBe(rows.length)
  expect(head!.hash).toBe(expectedPrev)
  return rows
}

describe('W2-2: full 17-module self-assembly, slice runtime overload, Outbox missing-consumer policies & operation surface shrinking', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function makeTempDbPath(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    return join(dir, 'slice.sqlite')
  }

  function baseSliceOptions(databasePath: string) {
    return {
      authBaseUrl: 'http://localhost',
      authSecret: TEST_AUTH_SECRET,
      cursorSecret: TEST_CURSOR_SECRET,
      databasePath,
      databaseSynchronous: 'OFF' as const,
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply' as const,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    }
  }

  it('retires composition/ and DomainEventBus completely, locks LEGACY_WORLD_IMPORT_ALLOWLIST to 0, keeps runtime.ts free of direct module instantiations, and syncs narrowed requires', () => {
    // 1. Deleted directories & zero-subscriber event bus
    expect(existsSync(resolve(SERVER_SRC_DIR, 'composition'))).toBe(false)
    expect(existsSync(resolve(SERVER_SRC_DIR, 'kernel/event-bus.ts'))).toBe(false)

    // 2. Ratchet permanently at 0 + full boundary check green
    expect(LEGACY_WORLD_IMPORT_ALLOWLIST).toEqual([])
    const boundaryReport = verifyRepositoryPackageBoundaries(REPO_ROOT)
    expect(boundaryReport.errors).toEqual([])

    // 3. runtime.ts contains ZERO direct module service constructions
    const runtimeSource = readFileSync(resolve(SERVER_SRC_DIR, 'runtime.ts'), 'utf8')
    expect(runtimeSource).not.toMatch(
      /\bnew\s+(?:IdentityService|HospitalPackService|DataGovernanceService|ClinicalEvidenceService|CdsService|BillingService|DiagnosticsService|PharmacyService|OutpatientService|InpatientModuleService|DrgCnService|CaseSimulationService|AgentRuntimeService|LakehouseService|VoiceService|FhirInteropService|AgentMirageService)\b/,
    )
    expect(runtimeSource).not.toContain('DomainEventBus')

    // 4. Narrowed module requires synced in CANONICAL_MODULE_CATALOG
    expect(CANONICAL_MODULE_CATALOG.find(item => item.id === 'outpatient')?.dependsOn).toEqual([
      'identity',
      'hospital-catalog',
      'clinical-evidence',
    ])
    expect(CANONICAL_MODULE_CATALOG.find(item => item.id === 'agent-runtime')?.dependsOn).toEqual([
      'identity',
      'hospital-catalog',
    ])
    expect(CANONICAL_MODULE_CATALOG.find(item => item.id === 'case-simulation')?.dependsOn).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
    ])
  }, 30_000)

  it('boots minimal vertical slices via createClinMeshRuntime slice overload, rejects missing hard deps fail-closed, throws ModuleDisabledError on disabled optionalConsumes ports, and guards disabled routes with 503 MODULE_DISABLED', async () => {
    // 1. Fail-closed when a hard dependency is omitted in slice config (outpatient requires clinical-evidence)
    const missingDepDb = await makeTempDbPath('clinmesh-w2-2-missing-dep-')
    await expect(createClinMeshRuntime({
      ...baseSliceOptions(missingDepDb),
      assembly: {
        enabledModules: ['identity', 'hospital-catalog', 'outpatient'],
      },
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof ModuleGraphError && error.code === 'MISSING_DEPENDENCY'
    ))

    // 2. Outpatient-only slice (NO billing, pharmacy, diagnostics, cds, inpatient, case-simulation, agent-runtime)
    const opDb = await makeTempDbPath('clinmesh-w2-2-outpatient-slice-')
    const opSlice = await createClinMeshRuntime({
      ...baseSliceOptions(opDb),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'outpatient'],
      },
    })
    cleanups.push(() => opSlice.close())

    expect(opSlice.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'outpatient',
    ])
    expect(opSlice.tryResolvePort(OUTPATIENT_PORT)).toBeDefined()
    expect(opSlice.tryResolvePort(BILLING_PORT)).toBeUndefined()

    const registrarCookie = await signInSlice(opSlice, 'registrar@demo.clinmesh.local')
    const regCatalogResp = await opSlice.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })
    expect(regCatalogResp.status, await regCatalogResp.clone().text()).toBe(200)
    const regCatalog = registrationCatalogSchema.parse(await regCatalogResp.json())
    expect(regCatalog.departments.length).toBeGreaterThan(0)

    // Disabled modules' HTTP routes deterministically return 503 MODULE_DISABLED
    for (const [method, path] of [
      ['GET', '/api/his/v1/inpatient/admissions'],
      ['GET', '/api/his/v1/pharmacy/queue'],
      ['GET', '/api/his/v1/billing/cases/nonexistent-case'],
      ['GET', '/api/sim/v1/scenario-runs/current'],
      ['GET', '/api/agents/capabilities'],
    ] as const) {
      const resp = await opSlice.app.request(path, {
        method,
        headers: { cookie: registrarCookie },
      })
      expect(resp.status, `${method} ${path} must return 503 MODULE_DISABLED`).toBe(503)
      expect(await resp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
    }

    // Invoking an optionalConsumes peer port inside outpatient when pharmacy/billing/diagnostics are disabled
    // deterministically throws ModuleDisabledError (status 503, code 'MODULE_DISABLED')
    const doctorCookie = await signInSlice(opSlice, 'doctor@demo.clinmesh.local')
    const doctorSession = await opSlice.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))
    const outpatientPort = opSlice.resolvePort(OUTPATIENT_PORT)
    let capturedError: unknown
    try {
      outpatientPort.clinicalCatalog(doctorSession.actor)
    } catch (error) {
      capturedError = error
    }
    expect(capturedError).toBeInstanceOf(ModuleDisabledError)
    expect((capturedError as ModuleDisabledError).code).toBe('MODULE_DISABLED')
    expect((capturedError as ModuleDisabledError).status).toBe(503)

    // 3. Narrowed case-simulation slice WITHOUT outpatient/inpatient/diagnostics/pharmacy/billing
    const simDb = await makeTempDbPath('clinmesh-w2-2-sim-slice-')
    const simSlice = await createClinMeshRuntime({
      ...baseSliceOptions(simDb),
      assembly: {
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'case-simulation'],
      },
    })
    cleanups.push(() => simSlice.close())
    expect(simSlice.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'case-simulation',
    ])

    // 4. Narrowed agent-runtime-only slice WITHOUT outpatient/inpatient/case-simulation
    const agentDb = await makeTempDbPath('clinmesh-w2-2-agent-slice-')
    const agentSlice = await createClinMeshRuntime({
      ...baseSliceOptions(agentDb),
      assembly: {
        enabledModules: ['identity', 'hospital-catalog', 'agent-runtime'],
      },
    })
    cleanups.push(() => agentSlice.close())
    expect(agentSlice.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'agent-runtime',
    ])
  }, 30_000)

  it('supports external adapter injection (externalPorts / externalAdapters) and privateClinicalOperators in slice runtime', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-2-external-adapters-')

    const customExternalEvidence: ExternalEvidenceSourcePort = {
      portKey: 'external-evidence-source',
      provider: 'external-adapter',
      queryPatientEvidence: () => ({
        status: 'ready',
        provider: 'external-adapter',
        visibleHistoryRecords: [],
        ingestedObservations: [],
      }),
    }
    const telemetryEvents: AgentOutputTelemetryEvent[] = []
    const customTelemetry: AgentOutputTelemetryPort = {
      record(event) {
        telemetryEvents.push(event)
      },
    }
    const customPrivateOperators: PrivateClinicalOperatorsPort = {
      operators: [
        {
          id: 'hospital-private-cardio-guard',
          kind: 'custom',
          version: '1.0.0',
          evaluate: input => ({ ok: true, input }),
        },
      ],
    }

    const slice = await createClinMeshRuntime({
      ...baseSliceOptions(dbPath),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'cds', 'agent-runtime'],
        externalPorts: [
          {
            token: EXTERNAL_EVIDENCE_SOURCE_PORT,
            implementation: customExternalEvidence,
            providerModuleId: 'external-hospital-adapter',
          },
        ],
        externalAdapters: [
          {
            token: AGENT_OUTPUT_TELEMETRY_PORT,
            implementation: customTelemetry,
            providerModuleId: 'external-telemetry-adapter',
          },
        ],
        privateClinicalOperators: customPrivateOperators,
      },
    })
    cleanups.push(() => slice.close())

    const resolvedExternalEvidence = slice.resolvePort(EXTERNAL_EVIDENCE_SOURCE_PORT)
    expect(isCapabilityPortInstrumented(resolvedExternalEvidence)).toBe(true)
    expect(getUnderlyingCapabilityPort(resolvedExternalEvidence)).toBe(customExternalEvidence)
    expect(getUnderlyingCapabilityPort(slice.resolvePort(CLINICAL_EVIDENCE_PORT).externalEvidenceSource)).toBe(customExternalEvidence)
    expect(slice.resolvePort(CLINICAL_EVIDENCE_PORT).privateOperators).toEqual(customPrivateOperators.operators)
    expect(slice.resolvePort(AGENT_OUTPUT_TELEMETRY_PORT)).toBe(customTelemetry)
    expect(telemetryEvents).toEqual([])
  })

  it('applies Outbox missing-consumer policies (route-to-external-port and ack-and-audit-ignored) with zero backlog, zero retry loops, and intact audit_head hash chain', async () => {
    // Part A: route-to-external-port WITH externalOutboxHandlers attached
    const routedDb = await makeTempDbPath('clinmesh-w2-2-outbox-routed-')
    const externalReceived: OutboxHandlerInput[] = []
    const routedSlice = await createClinMeshRuntime({
      ...baseSliceOptions(routedDb),
      assembly: {
        enabledModules: ['identity', 'hospital-catalog', 'billing'],
        externalOutboxHandlers: {
          'laboratory.accept-request': async (event) => {
            externalReceived.push(event)
            return { status: 'completed' }
          },
        },
      },
    })
    cleanups.push(() => routedSlice.close())

    const routedExecutor = new CommandExecutor(routedSlice.database, new FhirRepository(routedSlice.database))
    const routedDedupKey = `evt-ext-${randomUUID()}`
    routedExecutor.execute({
      context: {
        actorId: 'actor-doctor',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ queued: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${routedDedupKey}`,
      input: { requestId: 'lab-ext-1' },
      operation: 'test.enqueue-external-lab',
    }, tx => {
      tx.enqueue({
        dedupKey: routedDedupKey,
        kind: 'laboratory.accept-request',
        payload: { requestId: 'lab-ext-1' },
      })
      return { data: { queued: true }, effects: [] }
    })

    await routedSlice.dispatchPending()

    expect(externalReceived).toHaveLength(1)
    expect(externalReceived[0]?.payload).toEqual({ requestId: 'lab-ext-1' })
    const routedRow = routedSlice.database.driver.prepare(`
      SELECT event_id, status, attempt FROM outbox_event WHERE dedup_key = ?
    `).get(routedDedupKey) as { event_id: string; status: string; attempt: number }
    expect(externalReceived[0]?.eventId).toBe(routedRow.event_id)
    expect({ status: routedRow.status, attempt: routedRow.attempt }).toEqual({ status: 'completed', attempt: 1 })
    const routedAudits = assertAuditChainIntact(routedSlice)
    expect(routedAudits.some(row => row.operation === 'outbox.missing-consumer.routed-external')).toBe(true)

    // Also verify route-to-external-port WITHOUT an external handler attached (pharmacy disabled) acknowledges cleanly
    const pharmacyDedupKey = `evt-no-consumer-pharmacy-${randomUUID()}`
    routedExecutor.execute({
      context: {
        actorId: 'actor-doctor',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ queued: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${pharmacyDedupKey}`,
      input: { prescriptionId: 'rx-ignored-1' },
      operation: 'test.enqueue-ignored-pharmacy',
    }, tx => {
      tx.enqueue({
        dedupKey: pharmacyDedupKey,
        kind: 'pharmacy.ready',
        payload: { caseId: 'case-ignored-1', prescriptionId: 'rx-ignored-1' },
      })
      return { data: { queued: true }, effects: [] }
    })
    await routedSlice.dispatchPending()
    const pharmacyAckRow = routedSlice.database.driver.prepare(`
      SELECT status, attempt FROM outbox_event WHERE dedup_key = ?
    `).get(pharmacyDedupKey) as { status: string; attempt: number }
    expect(pharmacyAckRow).toEqual({ status: 'completed', attempt: 1 })
    const routedAuditsAfterIgnore = assertAuditChainIntact(routedSlice)
    expect(routedAuditsAfterIgnore.some(row => row.operation === 'outbox.missing-consumer.acknowledged-ignored')).toBe(true)

    // Part B: ack-and-audit-ignored (inpatient enabled, drg-cn disabled)
    const ackDb = await makeTempDbPath('clinmesh-w2-2-outbox-ack-')
    const ackSlice = await createClinMeshRuntime({
      ...baseSliceOptions(ackDb),
      assembly: {
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'billing',
          'diagnostics',
          'pharmacy',
          'outpatient',
          'inpatient',
        ],
      },
    })
    cleanups.push(() => ackSlice.close())

    expect(ackSlice.bootedModules).not.toContain('case-simulation')
    expect(ackSlice.bootedModules).not.toContain('drg-cn')

    const ackExecutor = new CommandExecutor(ackSlice.database, new FhirRepository(ackSlice.database))
    const drgDedupKey = `evt-no-consumer-drg-${randomUUID()}`
    ackExecutor.execute({
      context: {
        actorId: 'actor-doctor',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ queued: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${drgDedupKey}`,
      input: { admissionId: 'adm-ignored-1' },
      operation: 'test.enqueue-ignored-events',
    }, tx => {
      tx.enqueue({
        dedupKey: drgDedupKey,
        kind: 'inpatient.drg.followup',
        payload: { admissionId: 'adm-ignored-1' },
      })
      return { data: { queued: true }, effects: [] }
    })

    await ackSlice.dispatchPending()

    // Zero pending / failed / retry rows — acknowledged cleanly on attempt 1!
    const ackRows = ackSlice.database.driver.prepare(`
      SELECT dedup_key, status, attempt FROM outbox_event
      WHERE dedup_key = ?
      ORDER BY dedup_key ASC
    `).all(drgDedupKey) as Array<{ dedup_key: string; status: string; attempt: number }>
    expect(ackRows).toHaveLength(1)
    for (const row of ackRows) {
      expect(row.status).toBe('completed')
      expect(row.attempt).toBe(1)
    }
    const backlogCount = (ackSlice.database.driver.prepare(`
      SELECT COUNT(*) AS count FROM outbox_event WHERE status != 'completed'
    `).get() as { count: number }).count
    expect(backlogCount).toBe(0)

    const ackAudits = assertAuditChainIntact(ackSlice)
    const ignoredAudits = ackAudits.filter(row => row.operation === 'outbox.missing-consumer.acknowledged-ignored')
    expect(ignoredAudits.length).toBeGreaterThanOrEqual(1)
  })

  it('shrinks callable operation discovery (/api/his/v1/operations, /api/agents/capabilities, agent-his-tools) when modules are disabled', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-2-op-surface-')
    const slice = await createClinMeshRuntime({
      ...baseSliceOptions(dbPath),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'clinical-evidence',
          'outpatient',
          'agent-runtime',
        ],
      },
    })
    cleanups.push(() => slice.close())

    const allowedOwners = new Set<string>(['kernel', ...slice.bootedModules])
    const adminCookie = await signInSlice(slice, 'admin@demo.clinmesh.local')
    const doctorCookie = await signInSlice(slice, 'doctor@demo.clinmesh.local')

    // 1. GET /api/his/v1/operations returns ONLY operations owned by kernel or booted modules
    const opsResp = await slice.app.request('/api/his/v1/operations', {
      headers: { cookie: doctorCookie },
    })
    expect(opsResp.status, await opsResp.clone().text()).toBe(200)
    const opsBody = activeHisOperationsResponseSchema.parse(await opsResp.json())
    expect(opsBody.bootedModules).toEqual(slice.bootedModules)
    expect(opsBody.operations.length).toBeGreaterThan(0)
    expect(opsBody.operations.every(op => allowedOwners.has(op.ownerModule))).toBe(true)
    expect(opsBody.operations.some(op => op.ownerModule === 'outpatient')).toBe(true)
    expect(opsBody.operations.some(op => op.ownerModule === 'inpatient')).toBe(false)
    expect(opsBody.operations.some(op => op.ownerModule === 'pharmacy')).toBe(false)
    expect(opsBody.operations.some(op => op.ownerModule === 'billing')).toBe(false)
    expect(opsBody.operations.some(op => op.ownerModule === 'diagnostics')).toBe(false)
    expect(opsBody.operations.some(op => op.ownerModule === 'case-simulation')).toBe(false)

    // 2. GET /api/agents/capabilities also shrinks operations to booted modules only
    const capResp = await slice.app.request('/api/agents/capabilities', {
      headers: { cookie: doctorCookie },
    })
    expect(capResp.status, await capResp.clone().text()).toBe(200)
    const capBody = agentCapabilitiesManifestSchema.parse(await capResp.json())
    const fullDoctorOpsCount = hisOperationCatalog.filter(op => op.roles.includes('outpatient-doctor')).length
    expect(capBody.counts.totalRoleOperations).toBeGreaterThan(0)
    expect(capBody.counts.totalRoleOperations).toBeLessThan(fullDoctorOpsCount)
    const opById = new Map(hisOperationCatalog.map(op => [op.id, op] as const))
    const advertisedOpIds = [
      ...capBody.confirmationOperations.map(item => item.operationId),
      ...capBody.sampleDefaultAllowedOperations.map(item => item.operationId),
    ]
    expect(advertisedOpIds.length).toBeGreaterThan(0)
    expect(advertisedOpIds.every(id => {
      const op = opById.get(id)
      return op !== undefined && allowedOwners.has(op.ownerModule)
    })).toBe(true)
    expect(advertisedOpIds.some(id => id.startsWith('inpatient.'))).toBe(false)
    expect(advertisedOpIds.some(id => id.startsWith('pharmacy.'))).toBe(false)
    expect(advertisedOpIds.some(id => id.startsWith('billing.'))).toBe(false)
    expect(advertisedOpIds.some(id => id.startsWith('consultation.laboratory-request.'))).toBe(false)
    expect(advertisedOpIds.some(id => id.startsWith('consultation.prescription.'))).toBe(false)

    // 3. Built-in clinician assistant tool projection (agent-his-tools.ts) excludes disabled modules' tools
    const agentRuntime = slice.resolvePort(AGENT_RUNTIME_PORT)
    const doctorTools = agentRuntime.agentSessions.getRoleAllowedHisToolNames?.('outpatient-doctor') ?? []
    expect(doctorTools.length).toBeGreaterThan(0)
    expect(doctorTools.some(name => name.includes('inpatient'))).toBe(false)
    expect(doctorTools.some(name => name.includes('prescription'))).toBe(false)
    expect(doctorTools.some(name => name.includes('laboratory_request'))).toBe(false)
    expect(doctorTools.some(name => name.includes('imaging_request'))).toBe(false)
    expect(doctorTools.some(name => name.includes('pathology_request'))).toBe(false)

    // 4. GET /api/assembly/v1/capabilities succeeds and reflects active modules
    const asmCapResp = await slice.app.request('/api/assembly/v1/capabilities', {
      headers: { cookie: adminCookie },
    })
    expect(asmCapResp.status, await asmCapResp.clone().text()).toBe(200)
  })

  it('guards all 14 disableable modules with 503 MODULE_DISABLED routes (including agent-runtime & diagnostics extra prefixes) and never resurrects unrequested domain modules on slice safe-mode rollback', async () => {
    // Part A: Core-only slice -> all 14 non-core modules disabled -> every representative route returns 503 MODULE_DISABLED
    const coreDb = await makeTempDbPath('clinmesh-w2-2-all-14-guards-')
    const coreSlice = await createClinMeshRuntime({
      ...baseSliceOptions(coreDb),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      },
    })
    cleanups.push(() => coreSlice.close())
    expect(coreSlice.bootedModules).toEqual(['identity', 'hospital-catalog', 'data-governance'])

    const adminCookie = await signInSlice(coreSlice, 'admin@demo.clinmesh.local')
    const guardChecks: ReadonlyArray<readonly [string, string, string]> = [
      ['clinical-evidence', 'GET', '/api/his/v1/catalogs/disease-packs'],
      ['cds', 'GET', '/api/his/v1/doctor/cases/case-1/guideline-topics'],
      ['diagnostics (imaging-assets)', 'GET', '/api/sim/v1/admin/imaging-assets/nonexistent'],
      ['diagnostics (pathology-assets)', 'GET', '/api/sim/v1/admin/pathology-assets/nonexistent'],
      ['diagnostics (examination-services)', 'GET', '/api/his/v1/doctor/cases/case-1/examination-services'],
      ['pharmacy', 'GET', '/api/his/v1/pharmacy/queue'],
      ['billing', 'GET', '/api/his/v1/billing/cases/case-1'],
      ['drg-cn', 'GET', '/api/his/v1/inpatient/admissions/adm-1/drg/review'],
      ['outpatient', 'GET', '/api/his/v1/doctor/queue'],
      ['inpatient', 'GET', '/api/his/v1/inpatient/admissions'],
      ['case-simulation (scenario)', 'GET', '/api/sim/v1/scenario-runs/current'],
      ['case-simulation (synthetic-cases)', 'GET', '/api/sim/v1/admin/synthetic-cases/case-1'],
      ['agent-runtime (capabilities)', 'GET', '/api/agents/capabilities'],
      ['agent-runtime (model-usage)', 'GET', '/api/model-usage/summary'],
      ['agent-runtime (artifacts root)', 'GET', '/api/artifacts'],
      ['agent-runtime (artifacts item)', 'GET', '/api/artifacts/art-1'],
      ['collaboration-canvas (open-artifact)', 'GET', '/api/open-artifact/status'],
      ['agent-runtime (evaluation)', 'POST', '/api/his/v1/evaluation/agent-output-score'],
      ['voice', 'GET', '/api/voice/config'],
      ['fhir-interop', 'GET', '/fhir/R5/metadata'],
      ['lakehouse', 'GET', '/api/data/v1/lakehouse/status'],
      ['agent-mirage', 'GET', '/api/agent/mirage/v1/status'],
    ]
    for (const [label, method, path] of guardChecks) {
      const resp = await coreSlice.app.request(path, {
        method,
        headers: { cookie: adminCookie },
      })
      expect(resp.status, `${label} (${method} ${path}) must return 503 MODULE_DISABLED`).toBe(503)
      expect(await resp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
    }
    const mountedPrefixes = coreSlice.moduleHost.disabledRouteGuards.map(g => `${g.moduleId}:${g.prefix}`)
    expect(mountedPrefixes).toContain('agent-runtime:/api/model-usage/*')
    expect(mountedPrefixes).toContain('agent-runtime:/api/artifacts')
    expect(mountedPrefixes).toContain('collaboration-canvas:/api/open-artifact')
    expect(mountedPrefixes).toContain('diagnostics:/api/sim/v1/admin/imaging-assets/*')

    // Part B: Slice safe-mode rollback must NEVER resurrect unrequested domain modules from persisted lastKnownGood
    const rollbackDir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-2-slice-rollback-'))
    cleanups.push(() => rm(rollbackDir, { recursive: true, force: true }))
    const rollbackProfilePath = join(rollbackDir, 'runtime-assembly.json')
    const fullWithLastKnownGood = createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: [
        'identity',
        'hospital-catalog',
        'data-governance',
        'clinical-evidence',
        'cds',
        'billing',
        'diagnostics',
        'pharmacy',
        'outpatient',
        'inpatient',
        'case-simulation',
        'agent-runtime',
      ],
      lastKnownGood: {
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'clinical-evidence',
          'cds',
          'billing',
          'diagnostics',
          'pharmacy',
          'outpatient',
          'inpatient',
          'case-simulation',
          'agent-runtime',
        ],
        verifiedAt: new Date().toISOString(),
      },
    })
    await writeFile(rollbackProfilePath, `${JSON.stringify(fullWithLastKnownGood, null, 2)}\n`, 'utf8')

    const rollbackSlice = await createClinMeshRuntime({
      ...baseSliceOptions(join(rollbackDir, 'clinmesh.sqlite')),
      dataGovernance: { runtimeAssemblyPath: rollbackProfilePath },
      optionalModuleLoaders: {
        voice: async () => {
          throw new Error('simulated optional voice failure during slice boot')
        },
      },
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'clinical-evidence',
          'outpatient',
          'voice',
        ],
      },
    })
    cleanups.push(() => rollbackSlice.close())

    expect(rollbackSlice.moduleHost.lastBootRollback?.failedModuleId).toBe('voice')
    expect(rollbackSlice.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'clinical-evidence',
      'outpatient',
    ])
    expect(rollbackSlice.bootedModules).not.toContain('inpatient')
    expect(rollbackSlice.bootedModules).not.toContain('pharmacy')
    expect(rollbackSlice.bootedModules).not.toContain('billing')
    expect(rollbackSlice.bootedModules).not.toContain('case-simulation')

    // Part C: Direct ModuleHost.boot with allowDomainSubset + lastKnownGood intersects with validatedDesiredSet
    const makeStubMod = (
      id: ModuleDefinition['id'],
      tier: ModuleDefinition['tier'],
      layer: ModuleDefinition['layer'],
    ): ModuleDefinition => ({
      id,
      layer,
      tier,
      worlds: ['sandbox', 'live'],
      requires: [],
      ownedTables: [],
      register() {},
    })
    const directHost = await ModuleHost.boot({
      allowDomainSubset: true,
      worldMode: 'sandbox',
      modules: [
        makeStubMod('identity', 'core', 1),
        makeStubMod('hospital-catalog', 'core', 1),
        makeStubMod('data-governance', 'core', 1),
        makeStubMod('clinical-evidence', 'domain', 2),
        makeStubMod('billing', 'domain', 2),
        makeStubMod('pharmacy', 'domain', 2),
      ],
      optionalLoader: new OptionalModuleLoader([
        ['voice', async () => {
          throw new Error('direct optional voice boot failure')
        }],
      ]),
      profile: createDefaultRuntimeAssemblyProfile({
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'voice'],
        lastKnownGood: {
          enabledModules: [
            'identity',
            'hospital-catalog',
            'data-governance',
            'clinical-evidence',
            'billing',
            'pharmacy',
          ],
          verifiedAt: new Date().toISOString(),
        },
      }),
    })
    cleanups.push(() => directHost.shutdown())
    expect(directHost.lastBootRollback?.failedModuleId).toBe('voice')
    expect(directHost.bootedModules).toEqual([
      'data-governance',
      'hospital-catalog',
      'identity',
      'clinical-evidence',
    ])
    expect(directHost.bootedModules).not.toContain('billing')
    expect(directHost.bootedModules).not.toContain('pharmacy')
  }, 30_000)

  it('exercises real AgentOutputScorerService -> AgentOutputTelemetryPort, verifies DiagnosticSimulationResolverPort & PatientPersonaResponderPort attachment, and covers externalPortKey & inpatient.drg.agent.analyze atomic missing-consumer audit', async () => {
    const telemetryEvents: AgentOutputTelemetryEvent[] = []
    const customTelemetry: AgentOutputTelemetryPort = {
      record(event) {
        telemetryEvents.push(event)
      },
    }
    const sampleRubric = {
      items: [
        {
          expectedPatterns: ['阿托伐他汀|他汀'],
          id: 'statin-maintained',
          labelZh: '他汀治疗维持',
          omissionPenaltyPoints: 2,
          positivePoints: 3,
        },
      ],
      packId: 'coronary-cad',
      rubricId: 'w2-2-telemetry-rubric-v1',
      taskId: 'followup-review',
      version: '1.0.0',
    }

    // 1. Slice WITHOUT case-simulation & WITHOUT outpatient:
    //    - DiagnosticSimulationResolverPort & PatientPersonaResponderPort are absent
    //    - Scoring an outpatient case returns 503 MODULE_DISABLED AND records telemetry event
    const noSimDb = await makeTempDbPath('clinmesh-w2-2-no-sim-telemetry-')
    const noSimSlice = await createClinMeshRuntime({
      ...baseSliceOptions(noSimDb),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'agent-runtime'],
        externalAdapters: [
          {
            token: AGENT_OUTPUT_TELEMETRY_PORT,
            implementation: customTelemetry,
            providerModuleId: 'external-telemetry',
          },
        ],
      },
    })
    cleanups.push(() => noSimSlice.close())

    expect(noSimSlice.tryResolvePort(DIAGNOSTIC_SIMULATION_RESOLVER_PORT)).toBeUndefined()
    expect(noSimSlice.tryResolvePort(PATIENT_PERSONA_RESPONDER_PORT)).toBeUndefined()

    const noSimAdminCookie = await signInSlice(noSimSlice, 'admin@demo.clinmesh.local')
    const disabledScoreResp = await noSimSlice.app.request('/api/his/v1/evaluation/agent-output-score', {
      method: 'POST',
      headers: {
        cookie: noSimAdminCookie,
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        draftFields: { plan: '继续阿托伐他汀治疗。' },
        draftText: '继续阿托伐他汀治疗。',
        mode: 'controlled-stream',
        rubric: sampleRubric,
        subjectId: 'case-missing-outpatient',
        subjectKind: 'outpatient',
      }),
    })
    expect(disabledScoreResp.status, await disabledScoreResp.clone().text()).toBe(503)
    expect(await disabledScoreResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
    expect(telemetryEvents.length).toBeGreaterThan(0)
    expect(telemetryEvents.at(-1)).toMatchObject({
      operation: 'evaluation.agent-output-score',
      outcome: 'failed',
    })

    // 2. Slice WITH outpatient + clinical-evidence + agent-runtime: real outpatient scoring succeeds & emits telemetry 'success'
    const okScoreDb = await makeTempDbPath('clinmesh-w2-2-ok-telemetry-')
    const okSlice = await createClinMeshRuntime({
      ...baseSliceOptions(okScoreDb),
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'outpatient', 'agent-runtime'],
        externalAdapters: [
          {
            token: AGENT_OUTPUT_TELEMETRY_PORT,
            implementation: customTelemetry,
            providerModuleId: 'external-telemetry',
          },
        ],
      },
    })
    cleanups.push(() => okSlice.close())

    const registrarCookie = await signInSlice(okSlice, 'registrar@demo.clinmesh.local')
    const triageCookie = await signInSlice(okSlice, 'triage@demo.clinmesh.local')
    const doctorCookie = await signInSlice(okSlice, 'doctor@demo.clinmesh.local')
    const regCatResp = await okSlice.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })
    expect(regCatResp.status).toBe(200)
    const regCat = registrationCatalogSchema.parse(await regCatResp.json())

    const patResp = await okSlice.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        'content-type': 'application/json',
        origin: 'http://localhost',
        'idempotency-key': `w2-2-pat-${randomUUID()}`,
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1975-03-14',
          gender: 'male',
          identifier: `SYN-W2-2-${randomUUID().slice(0, 8)}`,
          name: '合成遥测测试患者',
        },
      }),
    })
    expect(patResp.status, await patResp.clone().text()).toBe(200)
    const patBody = await patResp.json() as { data: { patient: { id: string; versionId: string } } }

    const regResp = await okSlice.app.request('/api/his/v1/registrations/actions/register', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        'content-type': 'application/json',
        origin: 'http://localhost',
        'idempotency-key': `w2-2-reg-${randomUUID()}`,
      },
      body: JSON.stringify({
        expectedVersions: { [`Patient/${patBody.data.patient.id}`]: patBody.data.patient.versionId },
        input: {
          departmentId: regCat.departments[0]!.id,
          locationId: regCat.locations[0]!.id,
          patientId: patBody.data.patient.id,
          visitDate: regCat.virtualDate,
          visitTypeId: regCat.visitTypes[0]!.id,
        },
      }),
    })
    expect(regResp.status, await regResp.clone().text()).toBe(200)
    const regBody = await regResp.json() as { data: { encounterId: string; queueTaskId: string } }

    const triageResp = await okSlice.app.request(
      `/api/his/v1/encounters/${regBody.data.encounterId}/actions/record-triage`,
      {
        method: 'POST',
        headers: {
          cookie: triageCookie,
          'content-type': 'application/json',
          origin: 'http://localhost',
          'idempotency-key': `w2-2-tri-${randomUUID()}`,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${regBody.data.encounterId}`]: '1',
            [`Task/${regBody.data.queueTaskId}`]: '1',
          },
          input: {
            acuityCode: 'level-3',
            bloodPressure: { diastolicMmHg: 76, systolicMmHg: 120 },
            chiefComplaint: '合成门诊随访评测测试',
            heightCm: 170,
            oxygenSaturationPct: 99,
            pulseBpm: 72,
            respirationBpm: 18,
            temperatureC: 36.5,
            weightKg: 68,
          },
        }),
      },
    )
    expect(triageResp.status, await triageResp.clone().text()).toBe(200)
    const triageBody = await triageResp.json() as { data: { doctorTaskId: string; encounterVersion: string } }

    const startResp = await okSlice.app.request(
      `/api/his/v1/encounters/${regBody.data.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          'content-type': 'application/json',
          origin: 'http://localhost',
          'idempotency-key': `w2-2-start-${randomUUID()}`,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${regBody.data.encounterId}`]: triageBody.data.encounterVersion,
            [`Task/${triageBody.data.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(startResp.status, await startResp.clone().text()).toBe(200)

    const queueResp = await okSlice.app.request('/api/his/v1/doctor/queue', {
      headers: { cookie: doctorCookie },
    })
    expect(queueResp.status).toBe(200)
    const queueBody = await queueResp.json() as { items: Array<{ caseId: string; encounterId: string }> }
    const createdCase = queueBody.items.find(item => item.encounterId === regBody.data.encounterId)
    expect(createdCase).toBeDefined()

    const beforeCount = telemetryEvents.length
    const okScoreResp = await okSlice.app.request('/api/his/v1/evaluation/agent-output-score', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        draftFields: { plan: '继续口服阿托伐他汀维持降脂治疗。' },
        draftText: '继续口服阿托伐他汀维持降脂治疗。',
        mode: 'controlled-stream',
        rubric: sampleRubric,
        subjectId: createdCase!.caseId,
        subjectKind: 'outpatient',
      }),
    })
    expect(okScoreResp.status, await okScoreResp.clone().text()).toBe(200)
    expect(telemetryEvents.length).toBe(beforeCount + 1)
    expect(telemetryEvents.at(-1)).toMatchObject({
      operation: 'evaluation.agent-output-score',
      outcome: 'success',
    })

    // 3. Slice WITH case-simulation in sandbox: reverse ports ARE attached
    const withSimDb = await makeTempDbPath('clinmesh-w2-2-with-sim-ports-')
    const withSimSlice = await createClinMeshRuntime({
      ...baseSliceOptions(withSimDb),
      assembly: {
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'case-simulation'],
      },
    })
    cleanups.push(() => withSimSlice.close())
    expect(withSimSlice.tryResolvePort(DIAGNOSTIC_SIMULATION_RESOLVER_PORT)).toBeDefined()
    expect(withSimSlice.tryResolvePort(PATIENT_PERSONA_RESPONDER_PORT)).toBeDefined()

    // 4a. Outbox externalPortKey routing ('service-request-feed') when diagnostics is disabled
    const outboxPortKeyDb = await makeTempDbPath('clinmesh-w2-2-outbox-port-key-')
    const portKeyReceived: OutboxHandlerInput[] = []
    const portKeySlice = await createClinMeshRuntime({
      ...baseSliceOptions(outboxPortKeyDb),
      assembly: {
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'billing',
          'outpatient',
        ],
        externalOutboxHandlers: {
          'service-request-feed': async (event) => {
            portKeyReceived.push(event)
            return { status: 'completed' }
          },
        },
      },
    })
    cleanups.push(() => portKeySlice.close())

    expect(portKeySlice.bootedModules).not.toContain('diagnostics')
    expect(portKeySlice.bootedModules).not.toContain('case-simulation')

    const exec = new CommandExecutor(portKeySlice.database, new FhirRepository(portKeySlice.database))
    const feedKey = `evt-port-key-${randomUUID()}`
    exec.execute({
      context: {
        actorId: 'actor-doctor',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${feedKey}`,
      input: { feedKey },
      operation: 'test.enqueue-port-key',
    }, tx => {
      tx.enqueue({
        dedupKey: feedKey,
        kind: 'laboratory.accept-request',
        payload: { requestId: 'lab-via-port-key-1' },
      })
      return { data: { ok: true }, effects: [] }
    })

    await portKeySlice.dispatchPending()

    expect(portKeyReceived).toHaveLength(1)
    expect(portKeyReceived[0]?.payload).toEqual({ requestId: 'lab-via-port-key-1' })

    const feedOutboxRow = portKeySlice.database.driver.prepare(`
      SELECT dedup_key, status, attempt FROM outbox_event WHERE dedup_key = ?
    `).get(feedKey) as { dedup_key: string; status: string; attempt: number }
    expect(feedOutboxRow).toEqual({ dedup_key: feedKey, status: 'completed', attempt: 1 })
    const pendingBacklog = (portKeySlice.database.driver.prepare(`
      SELECT COUNT(*) AS count FROM outbox_event WHERE status != 'completed'
    `).get() as { count: number }).count
    expect(pendingBacklog).toBe(0)

    const auditRows = assertAuditChainIntact(portKeySlice)
    expect(auditRows.some(row => row.operation === 'outbox.missing-consumer.routed-external')).toBe(true)

    // 4b. inpatient.drg.agent.analyze atomic missing-consumer audit when agent-runtime & drg-cn are disabled
    const drgAgentNoRuntimeDb = await makeTempDbPath('clinmesh-w2-2-drg-agent-no-runtime-')
    const drgAgentNoRuntimeSlice = await createClinMeshRuntime({
      ...baseSliceOptions(drgAgentNoRuntimeDb),
      assembly: {
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'billing',
          'diagnostics',
          'pharmacy',
          'outpatient',
          'inpatient',
        ],
      },
    })
    cleanups.push(() => drgAgentNoRuntimeSlice.close())

    expect(drgAgentNoRuntimeSlice.bootedModules).not.toContain('agent-runtime')
    expect(drgAgentNoRuntimeSlice.bootedModules).not.toContain('drg-cn')

    const drgExec = new CommandExecutor(
      drgAgentNoRuntimeSlice.database,
      new FhirRepository(drgAgentNoRuntimeSlice.database),
    )
    const drgAgentKey = `evt-drg-agent-no-runtime-${randomUUID()}`
    drgExec.execute({
      context: {
        actorId: 'actor-doctor',
        epoch: 'epoch-1',
        roleCode: 'inpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${drgAgentKey}`,
      input: { drgAgentKey },
      operation: 'test.enqueue-drg-agent',
    }, tx => {
      tx.enqueue({
        dedupKey: drgAgentKey,
        kind: 'inpatient.drg.agent.analyze',
        payload: { taskId: 'drg-explain-task-1' },
      })
      return { data: { ok: true }, effects: [] }
    })

    await drgAgentNoRuntimeSlice.dispatchPending()

    const drgOutboxRow = drgAgentNoRuntimeSlice.database.driver.prepare(`
      SELECT dedup_key, status, attempt FROM outbox_event WHERE dedup_key = ?
    `).get(drgAgentKey) as { dedup_key: string; status: string; attempt: number }
    expect(drgOutboxRow).toEqual({ dedup_key: drgAgentKey, status: 'completed', attempt: 1 })
    const drgPendingBacklog = (drgAgentNoRuntimeSlice.database.driver.prepare(`
      SELECT COUNT(*) AS count FROM outbox_event WHERE status != 'completed'
    `).get() as { count: number }).count
    expect(drgPendingBacklog).toBe(0)

    const drgAuditRows = assertAuditChainIntact(drgAgentNoRuntimeSlice)
    expect(drgAuditRows.some(row => row.operation === 'outbox.missing-consumer.acknowledged-ignored')).toBe(true)

    // 5. Slice WITH inpatient + agent-runtime but WITHOUT drg-cn -> DRG explanation task emits atomic missing-consumer audit (never silent)
    const noDrgDb = await makeTempDbPath('clinmesh-w2-2-drg-explain-no-drg-')
    const noDrgSlice = await createClinMeshRuntime({
      ...baseSliceOptions(noDrgDb),
      assembly: {
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'billing',
          'diagnostics',
          'pharmacy',
          'outpatient',
          'inpatient',
          'agent-runtime',
        ],
      },
    })
    cleanups.push(() => noDrgSlice.close())
    expect(noDrgSlice.bootedModules).toContain('agent-runtime')
    expect(noDrgSlice.bootedModules).not.toContain('drg-cn')

    const noDrgExec = new CommandExecutor(noDrgSlice.database, new FhirRepository(noDrgSlice.database))
    const drgExplainKey = `evt-drg-explain-no-drg-${randomUUID()}`
    noDrgExec.execute({
      context: {
        actorId: 'actor-doctor',
        epoch: 'epoch-1',
        roleCode: 'inpatient-doctor',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${drgExplainKey}`,
      input: { drgExplainKey },
      operation: 'test.enqueue-drg-explain-without-drg-cn',
    }, tx => {
      tx.enqueue({
        dedupKey: drgExplainKey,
        kind: 'inpatient.drg.agent.analyze',
        payload: { taskId: 'drg-explain-unowned-by-surgery-1' },
      })
      return { data: { ok: true }, effects: [] }
    })

    await noDrgSlice.dispatchPending()

    const noDrgRow = noDrgSlice.database.driver.prepare(`
      SELECT status, attempt FROM outbox_event WHERE dedup_key = ?
    `).get(drgExplainKey) as { status: string; attempt: number }
    expect(noDrgRow).toEqual({ status: 'completed', attempt: 1 })
    const noDrgAudits = assertAuditChainIntact(noDrgSlice)
    expect(noDrgAudits.some(row => row.operation === 'outbox.missing-consumer.acknowledged-ignored')).toBe(true)
  }, 45_000)

  it('keeps slice boots from poisoning disk runtime-assembly.json, rejects legacy full-runtime over persisted specialist-lite with zero writes while server runtime boots it cleanly, and aligns Outbox lease with the 2x recommendation deadline', async () => {
    // 1. Codex P1 Part A: file-backed slice boot does NOT persist runtime-assembly.json to disk,
    //    and subsequent default full-runtime boot on the same DB/data dir succeeds cleanly.
    const sharedDir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-2-slice-then-full-'))
    cleanups.push(() => rm(sharedDir, { recursive: true, force: true }))
    const sharedDbPath = join(sharedDir, 'clinmesh.sqlite')
    const assemblyPath = join(sharedDir, 'runtime-assembly.json')

    const slice = await createClinMeshRuntime({
      ...baseSliceOptions(sharedDbPath),
      dataGovernance: { runtimeDataDir: sharedDir, syncOnBoot: false },
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'outpatient'],
      },
    })
    try {
      expect(slice.bootedModules).not.toContain('cds')
      expect(existsSync(assemblyPath)).toBe(false)
    } finally {
      await slice.close()
    }

    const fixedNow = new Date('2026-12-08T08:00:00.000Z')
    const fullAfterSlice = await createClinMeshRuntime({
      ...baseSliceOptions(sharedDbPath),
      dataGovernance: { runtimeDataDir: sharedDir, syncOnBoot: false },
      now: () => fixedNow,
    })
    try {
      expect(fullAfterSlice.moduleHost.bootedModules).toContain('cds')
      expect(fullAfterSlice.cds).toBeDefined()
      expect(existsSync(assemblyPath)).toBe(true)
    } finally {
      await fullAfterSlice.close()
    }

    // 2. When a persisted specialist-lite profile omitting cds ALREADY exists on disk:
    //    - legacy createClinMeshRuntime fails closed BEFORE ModuleHost.boot() with zero modification to runtime-assembly.json
    //    - createClinMeshServerRuntime boots the persisted specialist-lite slice cleanly without crashing on CDS_PORT or inflating disabled domain modules
    const persistedSliceProfile = createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      capabilityScope: 'specialist-lite',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'outpatient'],
      now: () => fixedNow,
    })
    const serializedPersistedSlice = `${JSON.stringify(persistedSliceProfile, null, 2)}\n`
    await writeFile(assemblyPath, serializedPersistedSlice, 'utf8')

    await expect(createClinMeshRuntime({
      ...baseSliceOptions(sharedDbPath),
      dataGovernance: { runtimeDataDir: sharedDir, runtimeAssemblyPath: assemblyPath, syncOnBoot: false },
      now: () => fixedNow,
    })).rejects.toThrow(/SLICE_OR_SERVER_RUNTIME_REQUIRED/)
    expect(readFileSync(assemblyPath, 'utf8')).toBe(serializedPersistedSlice)

    const serverOverPersistedSlice = await createClinMeshServerRuntime({
      ...baseSliceOptions(sharedDbPath),
      dataGovernance: { runtimeDataDir: sharedDir, runtimeAssemblyPath: assemblyPath, syncOnBoot: false },
      now: () => fixedNow,
    })
    cleanups.push(() => serverOverPersistedSlice.close())

    expect([...serverOverPersistedSlice.bootedModules].toSorted()).toEqual([
      'clinical-evidence',
      'data-governance',
      'hospital-catalog',
      'identity',
      'outpatient',
    ])
    expect(serverOverPersistedSlice.bootedModules).not.toContain('cds')
    expect(serverOverPersistedSlice.bootedModules).not.toContain('billing')
    expect(serverOverPersistedSlice.bootedModules).not.toContain('case-simulation')
    const diskAfterServerBoot = JSON.parse(readFileSync(assemblyPath, 'utf8')) as { enabledModules: string[] }
    expect([...diskAfterServerBoot.enabledModules].toSorted()).toEqual([
      'clinical-evidence',
      'data-governance',
      'hospital-catalog',
      'identity',
      'outpatient',
    ])

    // 3. Codex P2: recommendation deadline & Outbox lease share a single source of truth (120s deadline -> 125s lease by default).
    expect(DEFAULT_AI_TIMEOUT_MS).toBe(60_000)
    expect(OUTBOX_LEASE_BUFFER_MS).toBe(5_000)
    expect(computeRecommendationTimeoutMs()).toBe(120_000)
    expect(computeOutboxLeaseDurationMs()).toBe(125_000)
    expect(computeRecommendationTimeoutMs(40_000)).toBe(80_000)
    expect(computeOutboxLeaseDurationMs(40_000)).toBe(85_000)

    const leaseDedupKey = `evt-lease-check-${randomUUID()}`
    serverOverPersistedSlice.commands.execute({
      context: {
        actorId: 'actor-admin',
        epoch: 'epoch-1',
        roleCode: 'administrator',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ ok: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${leaseDedupKey}`,
      input: { leaseDedupKey },
      operation: 'test.enqueue-lease-duration-check',
    }, tx => {
      tx.enqueue({
        dedupKey: leaseDedupKey,
        kind: 'test.lease.duration-check',
        payload: {},
      })
      return { data: { ok: true }, effects: [] }
    })
    const leaseClaim = serverOverPersistedSlice.dispatcher.claimNext({
      kinds: ['test.lease.duration-check'],
    })
    expect(leaseClaim).toBeDefined()
    const leaseRow = serverOverPersistedSlice.database.driver.prepare(`
      SELECT leased_until FROM outbox_event WHERE event_id = ?
    `).get(leaseClaim!.eventId) as { leased_until: string | null } | undefined
    expect(leaseRow?.leased_until).toBeTruthy()
    expect(Date.parse(leaseRow!.leased_until!) - fixedNow.getTime()).toBe(125_000)
  }, 45_000)
})
