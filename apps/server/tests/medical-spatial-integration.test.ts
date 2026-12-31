import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apiErrorSchema,
  doctorCaseDetailSchema,
  imagingRequestDraftResponseSchema,
  issueImagingRequestResponseSchema,
} from '@clinmesh/contracts/his'
import {
  authoredCasePackPrepareResponseSchema,
  coronaryVersion,
} from '@clinmesh/contracts/inpatient-pci-data'
import {
  containsLocalFilesystemPath,
  medicalSpatialClinicalAiAdvisoryResponseSchema,
  medicalSpatialReleaseLeaseResponseSchema,
  medicalSpatialRenewLeaseResponseSchema,
  medicalSpatialSessionResponseSchema,
  medicalSpatialStatusResponseSchema,
  medicalSpatialStudyResearchHandoffResponseSchema,
} from '@clinmesh/contracts/medical-spatial'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_ENABLED_MODULE_IDS,
  ModuleLoaderError,
} from '../src/kernel/index.ts'
import {
  isOptionalPluginInstalled,
  loadOptionalPluginEntry,
} from '../src/optional-plugin-loader.ts'
import {
  buildMedicalSpatialWorkerEnv,
  computeMsbgMaxDiameterMm,
  importCtDicomFilesToCore,
  MEDICAL_SPATIAL_PORT,
  SanitizedDiagnosticRingBuffer,
  type MedicalSpatialClinicalAiAdvisoryRunInput,
  type MedicalSpatialClinicalAiAdvisoryRunResult,
  type MedicalSpatialRuntimeFactory,
  type MedicalSpatialStudioOpenOptions,
  type MedicalSpatialStudioRuntime,
  type MedicalSpatialStudyImportInput,
} from '../src/modules/medical-spatial/index.ts'
import { SqlitePerformanceProbe } from '../src/performance/sqlite-performance-probe.ts'
import type { CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import {
  caseBundle,
  generateCase,
  lungCancer,
  mutation,
  prepareImaging,
  SequenceSyntheaProvider,
  signIn,
  snomed,
  startConsultation,
  persona,
} from './fixtures/imaging-scenario.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'
import { practitionerRoleHeader } from './fixtures/request-role.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const AUTH_SECRET = 'medical-spatial-test-auth-secret-32-chars'
const CURSOR_SECRET = 'medical-spatial-test-cursor-secret-32-chars'
const DEMO_PASSWORD = 'Synthetic-Demo-Password-2026!'
const MASS_CT = 'synthetic-mass-ct'
const MASS_RADIOGRAPH = 'synthetic-mass-radiograph'

type TestRuntime = Awaited<ReturnType<typeof createTestClinMeshRuntime>>

interface FakeRuntimeRecorder {
  readonly factory: MedicalSpatialRuntimeFactory
  readonly acquireCalls: Array<MedicalSpatialStudioOpenOptions & { readonly projectId: string; readonly leaseId: string }>
  readonly renewCalls: Array<{ readonly workspaceDir: string; readonly leaseId: string }>
  readonly releaseCalls: Array<{ readonly workspaceDir: string; readonly leaseId: string }>
  readonly closeCalls: string[]
  shutdownCount: number
}

function createFakeStudioRuntimeRecorder(options: {
  readonly portStart?: number
  readonly volumeRefOnReadOnly?: string
  readonly forceBadOrigin?: string
} = {}): FakeRuntimeRecorder {
  let nextPort = options.portStart ?? 43100
  const activeLeases = new Map<string, { workspaceDir: string }>()
  const acquireCalls: FakeRuntimeRecorder['acquireCalls'] = []
  const renewCalls: FakeRuntimeRecorder['renewCalls'] = []
  const releaseCalls: FakeRuntimeRecorder['releaseCalls'] = []
  const closeCalls: string[] = []
  const recorder: FakeRuntimeRecorder = {
    acquireCalls,
    renewCalls,
    releaseCalls,
    closeCalls,
    shutdownCount: 0,
    factory: async (factoryOpts): Promise<MedicalSpatialStudioRuntime> => {
      const origin = options.forceBadOrigin ?? `http://127.0.0.1:${nextPort++}`
      return {
        async acquire(openOpts) {
          const leaseId = `lease_${randomUUID().slice(0, 12)}`
          activeLeases.set(leaseId, { workspaceDir: openOpts.workspaceDir })
          acquireCalls.push({
            ...openOpts,
            projectId: factoryOpts.projectId,
            leaseId,
          })
          return {
            leaseId,
            leaseExpiresAt: new Date(Date.now() + factoryOpts.leaseTtlMs).toISOString(),
            origin,
            workspaceId: 'ws_medical_spatial_test',
            projectId: factoryOpts.projectId,
            sessionToken: `ms_tok_${randomUUID().replaceAll('-', '')}`,
            ...(openOpts.readOnly === true && options.volumeRefOnReadOnly !== undefined
              ? { volumeRef: options.volumeRefOnReadOnly }
              : {}),
          }
        },
        renewLease(workspaceDir, leaseId) {
          renewCalls.push({ workspaceDir, leaseId })
          return activeLeases.has(leaseId)
        },
        release(workspaceDir, leaseId) {
          releaseCalls.push({ workspaceDir, leaseId })
          activeLeases.delete(leaseId)
        },
        async close(workspaceDir) {
          closeCalls.push(workspaceDir)
        },
        async shutdown() {
          recorder.shutdownCount += 1
          activeLeases.clear()
        },
      }
    },
  }
  return recorder
}

function headersWithRole(cookie: string, includeOrigin = true): Record<string, string> {
  return {
    cookie,
    ...practitionerRoleHeader(cookie),
    ...(includeOrigin ? { origin: ORIGIN } : {}),
  }
}

describe('Medical Spatial L4 optional plugin & clinical read-only CT bridge', () => {
  const runtimes: TestRuntime[] = []
  const tempDirs: string[] = []
  const httpServers: Array<ReturnType<typeof createServer>> = []

  afterEach(async () => {
    for (const server of httpServers.splice(0).reverse()) {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    for (const runtime of runtimes.splice(0).reverse()) {
      await runtime.close()
    }
    for (const dir of tempDirs.splice(0).reverse()) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  async function bootRuntime(overrides: Partial<CreateClinMeshRuntimeOptions> = {}) {
    const dir = await makeTempDir('clinmesh-ms-test-')
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      demoPassword: DEMO_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
      ...overrides,
    })
    runtimes.push(runtime)
    return { dir, runtime }
  }

  async function bootClinicalImagingRuntime(options: {
    readonly recorder?: FakeRuntimeRecorder
    readonly simulatedPythonWorkerAvailable?: boolean
    readonly leaseTtlMs?: number
    readonly onImport?: (input: MedicalSpatialStudyImportInput) => Promise<{ projectId: string; volumeRef: string }>
    readonly onAdvisoryRun?: (input: MedicalSpatialClinicalAiAdvisoryRunInput) => Promise<MedicalSpatialClinicalAiAdvisoryRunResult>
    readonly performanceObserver?: SqlitePerformanceProbe
    readonly examCode?: 'chest-ct-plain' | 'chest-radiograph'
  } = {}) {
    const dir = await makeTempDir('clinmesh-ms-clinical-')
    const catalogDirectory = join(dir, 'imaging-catalog')
    const assetDirectory = join(dir, 'imaging-assets')
    const recorder = options.recorder ?? createFakeStudioRuntimeRecorder()
    const importCalls: MedicalSpatialStudyImportInput[] = []
    const advisoryCalls: MedicalSpatialClinicalAiAdvisoryRunInput[] = []
    const syntheaProvider = new SequenceSyntheaProvider([
      caseBundle({
        gender: 'male',
        index: [{ ...lungCancer, resourceType: 'Condition' }],
        name: '肺部肿块患者',
      }),
      caseBundle({
        gender: 'male',
        index: [{ ...lungCancer, resourceType: 'Condition' }],
        name: '肺部肿块患者二号',
      }),
    ])
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      demoPassword: DEMO_PASSWORD,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
      imagingAssetDirectory: assetDirectory,
      imagingCatalogDirectory: catalogDirectory,
      medicalSpatial: {
        config: {
          workspaceDir: join(dir, 'medical-spatial'),
          ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
        },
        runtimeFactory: recorder.factory,
        simulatedPythonWorkerAvailable: options.simulatedPythonWorkerAvailable ?? true,
        studyImporter: async (input: MedicalSpatialStudyImportInput) => {
          importCalls.push(input)
          if (options.onImport !== undefined) {
            return options.onImport(input)
          }
          return {
            projectId: input.projectId,
            volumeRef: 'vol_ct_bridge_001@1',
          }
        },
        advisoryRunner: async (input: MedicalSpatialClinicalAiAdvisoryRunInput) => {
          advisoryCalls.push(input)
          if (options.onAdvisoryRun !== undefined) {
            return options.onAdvisoryRun(input)
          }
          return {
            modelId: input.modelId,
            modelDisplayName: '肺结节与肺实质检测 (Dataset 913)',
            backend: input.backend ?? 'heuristic-smoke',
            deviceUsed: 'cpu',
            segmentationRef: 'seg_adv_001@1',
            surfaces: [{
              segmentId: 'lung_nodules',
              label: '右肺占位参考区',
              meshRef: 'mesh_adv_001@1',
              binaryGeometryAssetId: 'asset-msbg-001',
              triangleCount: 1240,
              surfaceAreaMm2: 980.5,
              volumeMl: 14.2,
              maxDiameterMm: 28.4,
              boundsLPS: [-30, -10, -20, 0, 10, 30],
            }],
          }
        },
      },
      migrationMode: 'apply',
      outboxRetryDelayMs: 0,
      pathologyAssetDirectory: join(dir, 'pathology-assets'),
      pathologyCatalogDirectory: join(dir, 'pathology-catalog'),
      ...(options.performanceObserver === undefined ? {} : { performanceObserver: options.performanceObserver }),
      chatCompletionsProvider: {
        completeJson: async input => ({
          content: JSON.stringify(input.schemaName === 'patient_dialogue_reply' ? { reply: '好的，医生。' } : persona),
          model: 'fake-brief-model',
        }),
      },
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-brief-model',
      syntheaProvider,
      trustedOrigins: [ORIGIN],
    })
    runtimes.push(runtime)

    await installSyntheticImagingAssets({
      assetDirectory,
      assets: [
        { assetId: MASS_CT, examCode: 'chest-ct-plain' },
        { assetId: MASS_RADIOGRAPH, examCode: 'chest-radiograph' },
      ],
      catalogDirectory,
      matching: {
        codeSystem: snomed,
        profiles: [{
          ageRange: [40, 79],
          assets: { 'chest-ct-plain': MASS_CT, 'chest-radiograph': MASS_RADIOGRAPH },
          conditionCodes: [lungCancer.code],
          finding: 'positive',
          id: 'lung-mass-male',
          label: '肺部单发肿块（成年男性）',
          sex: 'male',
        }],
        ruleVersion: 1,
        schemaVersion: 1,
        sourceExamCodes: {},
        uncoveredConditions: [],
      },
    })

    const administrator = await signIn(runtime)
    const syntheticCaseId = await generateCase(runtime, administrator)
    await prepareImaging(runtime, administrator, [syntheticCaseId])
    const visit = await startConsultation(runtime, administrator, syntheticCaseId)
    const prereq = await satisfyOutpatientOrderPrerequisites(runtime, visit.doctor, visit.outpatientCaseId)
    const expectedVersions = { [`Encounter/${visit.encounterId}`]: prereq.encounterVersion }
    const examCode = options.examCode ?? 'chest-ct-plain'
    const serviceId = examCode === 'chest-ct-plain' ? 'imaging-chest-ct-plain' : 'imaging-chest-radiograph'

    const draft = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/imaging-request/draft`,
      mutation(visit.doctor, {
        expectedVersions,
        input: { expectedDraftVersion: 0, indication: '咳嗽两周', serviceId },
      }, 'PUT'),
    )
    expect(draft.status).toBe(200)
    const { draftVersion } = imagingRequestDraftResponseSchema.parse(await draft.json()).data
    const issued = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/imaging-request/actions/issue`,
      mutation(visit.doctor, { expectedVersions, input: { expectedDraftVersion: draftVersion } }),
    )
    expect(issued.status).toBe(200)
    const request = issueImagingRequestResponseSchema.parse(await issued.json()).data.request
    await payOutpatientInvestigation(runtime, {
      caseId: visit.outpatientCaseId,
      category: 'imaging',
      chargeItemId: request.billing!.chargeItemId,
    })
    while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* publish report */ }

    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    const studyId = detail.imagingRequests!.requests[0]!.report!.studyId
    return {
      administrator,
      advisoryCalls,
      assetDirectory,
      catalogDirectory,
      dir,
      importCalls,
      recorder,
      runtime,
      studyId,
      ...visit,
    }
  }

  it('keeps medical-spatial disabled by default with 503 MODULE_DISABLED and surfaces PLUGIN_NOT_INSTALLED when pruned', async () => {
    const recorder = createFakeStudioRuntimeRecorder()
    const { runtime } = await bootRuntime({
      medicalSpatial: { runtimeFactory: recorder.factory },
    })

    expect(runtime.moduleHost.bootedModules).not.toContain('medical-spatial')
    expect(runtime.moduleHost.ports.has(MEDICAL_SPATIAL_PORT)).toBe(false)
    expect(runtime.medicalSpatial).toBeUndefined()

    const adminCookie = await signIn(runtime)
    for (const [method, path] of [
      ['GET', '/api/medical-spatial/v1/status'],
      ['POST', '/api/medical-spatial/v1/sessions'],
      ['POST', '/api/medical-spatial/v1/studies/study-1/sessions'],
      ['POST', '/api/medical-spatial/v1/studies/study-1/research-handoff'],
      ['GET', '/api/medical-spatial/v1/studies/study-1/ai-advisory'],
      ['POST', '/api/medical-spatial/v1/studies/study-1/ai-advisory'],
    ] as const) {
      const response = await runtime.app.request(path, {
        method,
        headers: headersWithRole(adminCookie),
      })
      expect(response.status, `${method} ${path}`).toBe(503)
      expect(apiErrorSchema.parse(await response.json()).error.code).toBe('MODULE_DISABLED')
    }
    expect(recorder.acquireCalls).toHaveLength(0)

    // Simulate pruned optional plugin directory: loader fails closed with PLUGIN_NOT_INSTALLED.
    const emptyPluginsDir = await makeTempDir('clinmesh-ms-pruned-')
    expect(isOptionalPluginInstalled('medical-spatial', { pluginsRootDir: emptyPluginsDir })).toBe(false)
    await expect(
      loadOptionalPluginEntry('medical-spatial', { pluginsRootDir: emptyPluginsDir }),
    ).rejects.toSatisfy((error: unknown) => (
      error instanceof ModuleLoaderError
      && error.code === 'PLUGIN_NOT_INSTALLED'
      && error.moduleId === 'medical-spatial'
    ))
  })

  it('enforces human-only auth, practitioner role header, trusted Origin, and rejects Agent Capability Grant Bearer tokens', async () => {
    const recorder = createFakeStudioRuntimeRecorder()
    const { runtime } = await bootRuntime({
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
      medicalSpatial: { runtimeFactory: recorder.factory },
    })

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    // 1. Unauthenticated requests -> 401
    expect((await runtime.app.request('/api/medical-spatial/v1/status')).status).toBe(401)
    expect((await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: { origin: ORIGIN },
    })).status).toBe(401)

    // 2. Missing X-ClinMesh-Practitioner-Role header -> 400
    const missingRoleRes = await runtime.app.request('/api/medical-spatial/v1/status', {
      headers: { cookie: doctorCookie },
    })
    expect(missingRoleRes.status).toBe(400)

    // 3. Missing or untrusted Origin on mutation -> 403
    const missingOriginRes = await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: headersWithRole(doctorCookie, false),
    })
    expect(missingOriginRes.status).toBe(403)

    const evilOriginRes = await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: {
        ...headersWithRole(doctorCookie, false),
        origin: 'https://evil.example',
      },
    })
    expect(evilOriginRes.status).toBe(403)

    // 4. External Agent Capability Grant Bearer token is strictly rejected on every endpoint
    const adminCtx = await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json() as { actor: { practitionerRoleId: string } }
    const clientResp = await runtime.app.request('/api/agent/v1/clients', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `ms-client-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(adminCookie),
      },
      body: JSON.stringify({ name: 'Medical Spatial Test Agent' }),
    })
    expect(clientResp.status).toBe(200)
    const { agentClientId } = await clientResp.json() as { agentClientId: string }

    // Attempting to include human-only medical-spatial study operations in a grant fails closed
    for (const forbiddenOpId of [
      'medical-spatial.study-session.create',
      'medical-spatial.study-research-handoff.create',
      'medical-spatial.study-ai-advisory.run',
    ] as const) {
      const forbiddenGrantResp = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': `ms-bad-grant-${randomUUID()}`,
          origin: ORIGIN,
          ...practitionerRoleHeader(adminCookie),
        },
        body: JSON.stringify({
          agentClientId,
          practitionerRoleId: adminCtx.actor.practitionerRoleId,
          purpose: 'evaluation',
          operationIds: [forbiddenOpId],
          ttlSeconds: 300,
        }),
      })
      expect(forbiddenGrantResp.status, `Grant with ${forbiddenOpId} must be rejected`).toBe(403)
    }

    // Valid read grant still cannot access any /api/medical-spatial/v1/* endpoint
    const validGrantResp = await runtime.app.request('/api/agent/v1/grants', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `ms-ok-grant-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(adminCookie),
      },
      body: JSON.stringify({
        agentClientId,
        practitionerRoleId: adminCtx.actor.practitionerRoleId,
        purpose: 'evaluation',
        operationIds: ['admin.deployment-policy.read'],
        ttlSeconds: 300,
      }),
    })
    expect(validGrantResp.status).toBe(200)
    const { token: agentToken } = await validGrantResp.json() as { token: string }

    for (const [method, path] of [
      ['GET', '/api/medical-spatial/v1/status'],
      ['POST', '/api/medical-spatial/v1/sessions'],
      ['POST', '/api/medical-spatial/v1/studies/study-1/sessions'],
      ['POST', '/api/medical-spatial/v1/studies/study-1/research-handoff'],
      ['GET', '/api/medical-spatial/v1/studies/study-1/ai-advisory'],
      ['POST', '/api/medical-spatial/v1/studies/study-1/ai-advisory'],
    ] as const) {
      const resp = await runtime.app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${agentToken}`,
          origin: ORIGIN,
        },
      })
      expect(resp.status, `Agent token must be rejected on ${method} ${path}`).toBe(403)
    }
    expect(recorder.acquireCalls).toHaveLength(0)
  })

  it('manages research lease lifecycle, cross-user/epoch isolation, Zone 2 workspace isolation, zero Operational SQLite writes, and DeploymentPolicyGuard', async () => {
    const probe = new SqlitePerformanceProbe()
    const recorder = createFakeStudioRuntimeRecorder()
    const dir = await makeTempDir('clinmesh-ms-lifecycle-')
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      demoPassword: DEMO_PASSWORD,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
      medicalSpatial: {
        config: { workspaceDir: join(dir, 'medical-spatial') },
        runtimeFactory: recorder.factory,
      },
      migrationMode: 'apply',
      performanceObserver: probe,
      trustedOrigins: [ORIGIN],
    })
    runtimes.push(runtime)

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    // 1. Healthy status
    const statusRes = await runtime.app.request('/api/medical-spatial/v1/status', {
      headers: headersWithRole(doctorCookie, false),
    })
    expect(statusRes.status).toBe(200)
    const statusBody = medicalSpatialStatusResponseSchema.parse(await statusRes.json())
    expect(statusBody).toMatchObject({
      enabled: true,
      state: 'ready',
      available: true,
      clinicalBridgeAvailable: true,
      pythonWorkerAvailable: true,
      pythonWorkerStatus: 'ready',
      assistantEnabled: false,
      writeAllowed: true,
      exportAllowed: true,
      workspaceIsolation: 'zone-2-medical-spatial',
    })

    // 2. Acquire, renew, release write ZERO rows into Operational SQLite & isolate workspace under Zone 2 dir
    probe.reset()
    const createRes = await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: {
        ...headersWithRole(doctorCookie),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ projectId: 'lung-nodule-cohort' }),
    })
    expect(createRes.status).toBe(201)
    expect(createRes.headers.get('cache-control')).toBe('no-store')
    const createdText = await createRes.text()
    expect(containsLocalFilesystemPath(createdText)).toBe(false)
    const session = medicalSpatialSessionResponseSchema.parse(JSON.parse(createdText))
    expect(session.projectId).toBe('lung-nodule-cohort')
    expect(session.readOnly).toBe(false)
    expect(session.assistantEnabled).toBe(false)
    expect(session.coreProxyBasePath).toBe(`/api/medical-spatial/v1/leases/${session.leaseId}/core`)
    expect(createdText).not.toContain('ms_tok_')
    expect(createdText).not.toContain('127.0.0.1')
    expect(probe.snapshot().writeCount).toBe(0)
    expect(recorder.acquireCalls[0]?.workspaceDir.startsWith(join(dir, 'medical-spatial', 'research'))).toBe(true)
    expect(recorder.acquireCalls[0]?.allowAllProjects).toBe(true)
    expect(recorder.acquireCalls[0]?.headless).toBe(true)
    expect(existsSync(recorder.acquireCalls[0]!.workspaceDir)).toBe(true)

    // Cross-user renew & release -> 403
    const crossRenew = await runtime.app.request(`/api/medical-spatial/v1/leases/${session.leaseId}/renew`, {
      method: 'POST',
      headers: headersWithRole(adminCookie),
    })
    expect(crossRenew.status).toBe(403)
    const crossRelease = await runtime.app.request(`/api/medical-spatial/v1/leases/${session.leaseId}/release`, {
      method: 'POST',
      headers: headersWithRole(adminCookie),
    })
    expect(crossRelease.status).toBe(403)

    // Owner renew -> 200 with zero SQLite writes
    probe.reset()
    const renewRes = await runtime.app.request(`/api/medical-spatial/v1/leases/${session.leaseId}/renew`, {
      method: 'POST',
      headers: headersWithRole(doctorCookie),
    })
    expect(renewRes.status).toBe(200)
    expect(medicalSpatialRenewLeaseResponseSchema.parse(await renewRes.json()).renewed).toBe(true)
    expect(probe.snapshot().writeCount).toBe(0)

    // Owner release -> 200, idempotent on second call
    probe.reset()
    const releaseRes = await runtime.app.request(`/api/medical-spatial/v1/leases/${session.leaseId}/release`, {
      method: 'POST',
      headers: headersWithRole(doctorCookie),
    })
    expect(releaseRes.status).toBe(200)
    expect(medicalSpatialReleaseLeaseResponseSchema.parse(await releaseRes.json()).released).toBe(true)
    expect(probe.snapshot().writeCount).toBe(0)

    const releaseAgain = await runtime.app.request(`/api/medical-spatial/v1/leases/${session.leaseId}/release`, {
      method: 'POST',
      headers: headersWithRole(doctorCookie),
    })
    expect(releaseAgain.status).toBe(200)

    // 3. Epoch reset invalidates active lease -> 409 MEDICAL_SPATIAL_LEASE_EXPIRED
    const epochSessionRes = await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(epochSessionRes.status).toBe(201)
    const epochSession = medicalSpatialSessionResponseSchema.parse(await epochSessionRes.json())

    const resetRes = await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      mutation(adminCookie, {}),
    )
    expect(resetRes.status).toBe(200)
    const doctorAfterReset = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const staleRenew = await runtime.app.request(`/api/medical-spatial/v1/leases/${epochSession.leaseId}/renew`, {
      method: 'POST',
      headers: headersWithRole(doctorAfterReset),
    })
    expect(staleRenew.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRenew.json()).error.code).toBe('MEDICAL_SPATIAL_LEASE_EXPIRED')

    // 4. DeploymentPolicyGuard: turning off pluginWriteBusinessDb & localFileExport blocks writable sessions while preserving readOnly
    const adminAfterReset = await signIn(runtime, 'admin@demo.clinmesh.local')
    const policyRes = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: adminAfterReset,
        'idempotency-key': `ms-policy-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(adminAfterReset),
      },
      body: JSON.stringify({
        pluginWriteBusinessDb: false,
        localFileExport: false,
      }),
    })
    expect(policyRes.status).toBe(200)

    const restrictedStatus = medicalSpatialStatusResponseSchema.parse(await (await runtime.app.request(
      '/api/medical-spatial/v1/status',
      { headers: headersWithRole(doctorAfterReset, false) },
    )).json())
    expect(restrictedStatus).toMatchObject({
      state: 'degraded',
      degradedReasonCode: 'DEPLOYMENT_POLICY_RESTRICTED',
      writeAllowed: false,
      exportAllowed: false,
      assistantEnabled: false,
    })

    const blockedWrite = await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: { ...headersWithRole(doctorAfterReset), 'content-type': 'application/json' },
      body: JSON.stringify({ readOnly: false }),
    })
    expect(blockedWrite.status).toBe(403)
    expect(apiErrorSchema.parse(await blockedWrite.json()).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')

    const allowedReadOnly = await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: { ...headersWithRole(doctorAfterReset), 'content-type': 'application/json' },
      body: JSON.stringify({ readOnly: true }),
    })
    expect(allowedReadOnly.status).toBe(201)
    const roSession = medicalSpatialSessionResponseSchema.parse(await allowedReadOnly.json())
    expect(roSession.readOnly).toBe(true)
    expect(roSession.exportAllowed).toBe(false)

    // 5. runtime.close() cleanly shuts down managed sidecar runtimes
    await runtime.close()
    runtimes.pop()
    expect(recorder.shutdownCount).toBeGreaterThanOrEqual(1)
  })

  it('degrades gracefully without 500 crashes when external runtime, bundle, host, or Python worker are missing', async () => {
    const emptyEnv = { PATH: '' }

    // Case A: Completely unconfigured external runtime
    {
      const { runtime } = await bootRuntime({
        enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
        medicalSpatial: { env: emptyEnv },
      })
      try {
        const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
        const status = medicalSpatialStatusResponseSchema.parse(await (await runtime.app.request(
          '/api/medical-spatial/v1/status',
          { headers: headersWithRole(doctor, false) },
        )).json())
        expect(status).toMatchObject({
          state: 'unavailable',
          available: false,
          degradedReasonCode: 'RUNTIME_NOT_CONFIGURED',
        })
        const openResp = await runtime.app.request('/api/medical-spatial/v1/sessions', {
          method: 'POST',
          headers: headersWithRole(doctor),
        })
        expect(openResp.status).toBe(503)
        const openText = await openResp.text()
        expect(containsLocalFilesystemPath(openText)).toBe(false)
        expect(apiErrorSchema.parse(JSON.parse(openText)).error.reason).toBe('RUNTIME_NOT_CONFIGURED')
      } finally {
        await runtime.close()
        runtimes.pop()
      }
    }

    // Case B: Root exists but serverEntry is missing -> SERVER_ENTRY_MISSING
    const fakeRoot = await makeTempDir('clinmesh-ms-fakeroot-')
    {
      const { runtime } = await bootRuntime({
        enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
        medicalSpatial: { config: { root: fakeRoot }, env: emptyEnv },
      })
      try {
        const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
        const status = medicalSpatialStatusResponseSchema.parse(await (await runtime.app.request(
          '/api/medical-spatial/v1/status',
          { headers: headersWithRole(doctor, false) },
        )).json())
        expect(status.degradedReasonCode).toBe('SERVER_ENTRY_MISSING')
        expect(containsLocalFilesystemPath(JSON.stringify(status))).toBe(false)
      } finally {
        await runtime.close()
        runtimes.pop()
      }
    }

    // Case C: serverEntry exists (Core-only headless requires NO webDir or @medical-spatial/host!), Python worker missing -> degraded PYTHON_WORKER_MISSING
    await mkdir(join(fakeRoot, 'apps', 'server', 'dist'), { recursive: true })
    await writeFile(join(fakeRoot, 'apps', 'server', 'dist', 'service-manager.js'), '// stub\n', 'utf8')
    {
      const { runtime } = await bootRuntime({
        enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
        medicalSpatial: {
          config: { root: fakeRoot, workerCommand: join(fakeRoot, 'missing-python.exe') },
          env: emptyEnv,
        },
      })
      try {
        const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
        const status = medicalSpatialStatusResponseSchema.parse(await (await runtime.app.request(
          '/api/medical-spatial/v1/status',
          { headers: headersWithRole(doctor, false) },
        )).json())
        expect(status).toMatchObject({
          state: 'degraded',
          available: true,
          clinicalBridgeAvailable: false,
          pythonWorkerAvailable: false,
          pythonWorkerStatus: 'missing',
          degradedReasonCode: 'PYTHON_WORKER_MISSING',
        })
        expect(containsLocalFilesystemPath(JSON.stringify(status))).toBe(false)
      } finally {
        await runtime.close()
        runtimes.pop()
      }
    }
  }, 60_000)

  it('bridges authorized chest-ct-plain DICOM slices via server-internal headless import, caches by studyId+hash, issues strictly readOnly leases, and never leaks assetId or paths', async () => {
    const probe = new SqlitePerformanceProbe()
    const {
      administrator,
      assetDirectory,
      doctor,
      importCalls,
      recorder,
      runtime,
      studyId,
    } = await bootClinicalImagingRuntime({ performanceObserver: probe })

    // 1. Responsible doctor creates clinical 3D MPR session -> headless import + close + readOnly browser lease
    probe.reset()
    const firstResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/sessions`, {
      method: 'POST',
      headers: {
        ...headersWithRole(doctor),
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(firstResp.status).toBe(201)
    expect(firstResp.headers.get('cache-control')).toBe('no-store')
    const firstText = await firstResp.text()
    expect(firstText).not.toContain(MASS_CT)
    expect(containsLocalFilesystemPath(firstText)).toBe(false)
    const firstSession = medicalSpatialSessionResponseSchema.parse(JSON.parse(firstText))
    expect(firstSession).toMatchObject({
      readOnly: true,
      assistantEnabled: false,
      exportAllowed: false,
      pythonWorkerAvailable: true,
      volumeRef: 'vol_ct_bridge_001@1',
    })
    expect(probe.snapshot().writeCount).toBe(0)

    // Verify exact two-phase handoff: headless writable acquire -> studyImporter -> release + close -> readOnly headless Core acquire
    expect(importCalls).toHaveLength(1)
    expect(importCalls[0]!.dicomFiles).toHaveLength(3)
    expect(recorder.acquireCalls).toHaveLength(2)
    expect(recorder.acquireCalls[0]).toMatchObject({ readOnly: false, headless: true })
    expect(recorder.closeCalls).toEqual([recorder.acquireCalls[0]!.workspaceDir])
    expect(recorder.acquireCalls[1]).toMatchObject({
      readOnly: true,
      headless: true,
      allowAllProjects: false,
      workspaceDir: recorder.acquireCalls[0]!.workspaceDir,
    })

    // 2. Second request for the same studyId hits studyId + assetOutputHash cache -> zero re-import!
    const secondResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/sessions`, {
      method: 'POST',
      headers: {
        ...headersWithRole(doctor),
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(secondResp.status).toBe(201)
    const secondSession = medicalSpatialSessionResponseSchema.parse(await secondResp.json())
    expect(secondSession.readOnly).toBe(true)
    expect(secondSession.volumeRef).toBe('vol_ct_bridge_001@1')
    expect(importCalls).toHaveLength(1)
    expect(recorder.acquireCalls).toHaveLength(3)
    expect(recorder.acquireCalls[2]).toMatchObject({ readOnly: true, headless: true, allowAllProjects: false })

    // 3. Unauthorized roles and guessed assetId are rejected without leaking paths or assetId
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
    for (const cookie of [registrar, administrator]) {
      const denied = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/sessions`, {
        method: 'POST',
        headers: headersWithRole(cookie),
      })
      expect(denied.status).toBe(403)
      const deniedText = await denied.text()
      expect(deniedText).not.toContain(MASS_CT)
      expect(containsLocalFilesystemPath(deniedText)).toBe(false)
    }

    const guessedAsset = await runtime.app.request(`/api/medical-spatial/v1/studies/${MASS_CT}/sessions`, {
      method: 'POST',
      headers: headersWithRole(doctor),
    })
    expect(guessedAsset.status).toBe(404)

    // 4. Corrupted retained .dcm fails SHA-256 verification cleanly with 409 IMAGING_STUDY_UNAVAILABLE
    const seriesDir = join(assetDirectory, 'sources', MASS_CT, '0')
    const dcmNames = await readdir(seriesDir)
    const targetSlice = join(seriesDir, dcmNames[0]!)
    const originalSliceBytes = await readFile(targetSlice)
    await writeFile(targetSlice, Buffer.from('tampered-dicom-bytes'))

    const tamperedResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/sessions`, {
      method: 'POST',
      headers: headersWithRole(doctor),
    })
    expect(tamperedResp.status).toBe(409)
    const tamperedText = await tamperedResp.text()
    expect(tamperedText).not.toContain(MASS_CT)
    expect(containsLocalFilesystemPath(tamperedText)).toBe(false)
    expect(apiErrorSchema.parse(JSON.parse(tamperedText)).error.code).toBe('IMAGING_STUDY_UNAVAILABLE')

    // Restore slice bytes, then reset Epoch -> old studyId returns 404
    await writeFile(targetSlice, originalSliceBytes)
    expect((await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      mutation(administrator, {}),
    )).status).toBe(200)
    const doctorAfterReset = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const crossEpochResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/sessions`, {
      method: 'POST',
      headers: headersWithRole(doctorAfterReset),
    })
    expect(crossEpochResp.status).toBe(404)
  })

  it('reuses content-addressed read-only clinical CT cache across epoch resets, cleans up staging/, and still enforces cross-epoch studyId isolation', async () => {
    let createdStagingDir: string | undefined
    const {
      administrator,
      doctor,
      importCalls,
      recorder,
      runtime,
      studyId,
    } = await bootClinicalImagingRuntime({
      onImport: async (input) => {
        // Simulate Core leaving temporary upload slices in workspace/staging/ during import.
        const wsDir = recorder.acquireCalls.at(-1)?.workspaceDir
        if (wsDir !== undefined) {
          createdStagingDir = join(wsDir, 'staging')
          await mkdir(createdStagingDir, { recursive: true })
          await writeFile(join(createdStagingDir, 'slice-0001.dcm'), Buffer.from('staged-bytes'))
        }
        return { projectId: input.projectId, volumeRef: 'vol_cached_ct@1' }
      },
    })

    // First study triggers cold import and cleans up temporary staging/ directory after close
    const firstResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/sessions`, {
      method: 'POST',
      headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(firstResp.status).toBe(201)
    expect(importCalls).toHaveLength(1)
    expect(createdStagingDir).toBeDefined()
    expect(existsSync(createdStagingDir!)).toBe(false)

    // Reset sandbox into a new Epoch and issue a fresh chest CT study referencing the exact same verified DICOM bytes
    expect((await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      mutation(administrator, {}),
    )).status).toBe(200)

    const doctorAfterReset = await signIn(runtime, 'doctor@demo.clinmesh.local')

    // Old epoch studyId is still strictly rejected (404)
    const oldStudyResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/sessions`, {
      method: 'POST',
      headers: headersWithRole(doctorAfterReset),
    })
    expect(oldStudyResp.status).toBe(404)

    // Create a brand-new patient + chest CT study in epoch-2 via one-click chest-ct-3d golden case
    const goldenPrepareResp = await runtime.app.request(
      '/api/sim/v1/synthetic-cases/golden-pack/prepare',
      mutation(doctorAfterReset, {
        input: {
          expectedEpoch: 'epoch-2',
          journey: 'coronary-outpatient',
          selection: {
            draftId: 'chest-ct-3d',
            handoff: 'automatic',
            participation: 'human',
            previsitMode: 'human',
            runId: randomUUID(),
            version: coronaryVersion,
          },
        },
      }),
    )
    expect(goldenPrepareResp.status, await goldenPrepareResp.clone().text()).toBe(200)
    const goldenPrepared = authoredCasePackPrepareResponseSchema.parse(await goldenPrepareResp.json()).data
    const newCaseId = goldenPrepared.handoff?.outpatientCaseId
    expect(newCaseId).toBeTruthy()
    const reportedDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${newCaseId}`,
      { headers: headersWithRole(doctorAfterReset, false) },
    )).json())
    const newStudyId = reportedDetail.imagingRequests?.requests[0]?.report?.studyId
    expect(newStudyId).toBeTruthy()
    expect(newStudyId).not.toBe(studyId)

    // Opening 3D MPR on the new Epoch's new studyId hits the content-addressed read-only cache (zero re-import!)
    const secondEpochResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${newStudyId}/sessions`, {
      method: 'POST',
      headers: { ...headersWithRole(doctorAfterReset), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(secondEpochResp.status).toBe(201)
    const secondEpochSession = medicalSpatialSessionResponseSchema.parse(await secondEpochResp.json())
    expect(secondEpochSession.readOnly).toBe(true)
    expect(secondEpochSession.volumeRef).toBe('vol_cached_ct@1')
    expect(importCalls).toHaveLength(1)
  })

  it('hands off authorized clinical chest CT into the research workbench idempotently with 0 SQLite writes and enforces deployment policy & role boundaries', async () => {
    const probe = new SqlitePerformanceProbe()
    const {
      administrator,
      doctor,
      importCalls,
      recorder,
      runtime,
      studyId,
    } = await bootClinicalImagingRuntime({ performanceObserver: probe })

    probe.reset()
    const firstResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/research-handoff`, {
      method: 'POST',
      headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ title: '临床胸部 CT（AI / 3D 重建）' }),
    })
    expect(firstResp.status).toBe(200)
    expect(firstResp.headers.get('cache-control')).toBe('no-store')
    const firstRaw = await firstResp.text()
    expect(firstRaw).not.toContain(MASS_CT)
    expect(containsLocalFilesystemPath(firstRaw)).toBe(false)
    const firstHandoff = medicalSpatialStudyResearchHandoffResponseSchema.parse(JSON.parse(firstRaw))
    expect(firstHandoff).toMatchObject({
      projectName: '临床胸部 CT（AI / 3D 重建）',
      volumeRef: 'vol_ct_bridge_001@1',
      title: '临床胸部 CT（AI / 3D 重建）',
      alreadyImported: false,
    })
    expect(firstHandoff.projectId).toMatch(/^ct-[a-f0-9]{12}$/)
    expect(probe.snapshot().writeCount).toBe(0)
    expect(importCalls).toHaveLength(1)
    expect(importCalls[0]?.projectName).toBe('临床胸部 CT（AI / 3D 重建）')
    // Must acquire writable research workspace lease and release WITHOUT closing the shared research Core
    expect(recorder.acquireCalls).toHaveLength(1)
    expect(recorder.acquireCalls[0]).toMatchObject({ readOnly: false, headless: true, allowAllProjects: true })
    expect(recorder.releaseCalls).toHaveLength(1)
    expect(recorder.closeCalls).toHaveLength(0)

    // Second handoff for same studyId hits research handoff metadata -> instant idempotent hit
    const secondResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/research-handoff`, {
      method: 'POST',
      headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(secondResp.status).toBe(200)
    const secondHandoff = medicalSpatialStudyResearchHandoffResponseSchema.parse(await secondResp.json())
    expect(secondHandoff).toMatchObject({
      projectId: firstHandoff.projectId,
      volumeRef: firstHandoff.volumeRef,
      alreadyImported: true,
    })
    expect(importCalls).toHaveLength(1)

    // Unauthorized role -> 403
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const deniedRole = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/research-handoff`, {
      method: 'POST',
      headers: headersWithRole(registrar),
    })
    expect(deniedRole.status).toBe(403)

    // Disabling pluginWriteBusinessDb blocks research handoff with 403 DEPLOYMENT_POLICY_DISABLED
    expect((await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: administrator,
        'idempotency-key': `ms-handoff-policy-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(administrator),
      },
      body: JSON.stringify({ pluginWriteBusinessDb: false }),
    })).status).toBe(200)

    const policyBlocked = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/research-handoff`, {
      method: 'POST',
      headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(policyBlocked.status).toBe(403)
    expect(apiErrorSchema.parse(await policyBlocked.json()).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')

    // Re-enable pluginWriteBusinessDb and reset Epoch -> old studyId returns 404 on research-handoff
    expect((await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: administrator,
        'idempotency-key': `ms-handoff-policy-restore-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(administrator),
      },
      body: JSON.stringify({ pluginWriteBusinessDb: true }),
    })).status).toBe(200)
    expect((await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      mutation(administrator, {}),
    )).status).toBe(200)
    const doctorAfterReset = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const crossEpochHandoff = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/research-handoff`, {
      method: 'POST',
      headers: { ...headersWithRole(doctorAfterReset), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(crossEpochHandoff.status).toBe(404)

    // Non-CT study (chest-radiograph) -> 409 IMAGING_STUDY_UNAVAILABLE
    const xr = await bootClinicalImagingRuntime({ examCode: 'chest-radiograph' })
    const xrResp = await xr.runtime.app.request(`/api/medical-spatial/v1/studies/${xr.studyId}/research-handoff`, {
      method: 'POST',
      headers: headersWithRole(xr.doctor),
    })
    expect(xrResp.status).toBe(409)
    expect(apiErrorSchema.parse(await xrResp.json()).error.code).toBe('IMAGING_STUDY_UNAVAILABLE')
  })

  it('generates and caches Zone 2 clinical AI 3D advisory surfaces with strictly readOnly leases, 0 SQLite writes, and full role/policy/epoch guards (#1177)', async () => {
    const probe = new SqlitePerformanceProbe()
    const {
      administrator,
      advisoryCalls,
      doctor,
      importCalls,
      recorder,
      runtime,
      studyId,
    } = await bootClinicalImagingRuntime({ performanceObserver: probe })

    // 1. Before generation, GET /ai-advisory rejects invalid Origin: null (no silent URL-origin fallback)
    const nullOriginGet = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/ai-advisory?modelId=lung_nodules`, {
      method: 'GET',
      headers: { ...headersWithRole(doctor, false), origin: 'null' },
    })
    expect(nullOriginGet.status).toBe(403)
    expect(apiErrorSchema.parse(await nullOriginGet.json()).error.code).toBe('UNTRUSTED_ORIGIN')

    // Valid GET returns ready: false without triggering AI compute
    const emptyGet = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/ai-advisory?modelId=lung_nodules`, {
      method: 'GET',
      headers: headersWithRole(doctor, false),
    })
    expect(emptyGet.status).toBe(200)
    expect(medicalSpatialClinicalAiAdvisoryResponseSchema.parse(await emptyGet.json())).toMatchObject({
      ready: false,
      cached: false,
      surfaces: [],
    })
    expect(advisoryCalls).toHaveLength(0)

    // 2. Authorized POST generates advisory surfaces in Zone 2, closes writable Core, and issues a strictly readOnly browser lease
    probe.reset()
    const runResp = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'lung_nodules' }),
    })
    expect(runResp.status).toBe(200)
    const runRaw = await runResp.text()
    expect(runRaw).not.toContain(MASS_CT)
    expect(containsLocalFilesystemPath(runRaw)).toBe(false)
    const runData = medicalSpatialClinicalAiAdvisoryResponseSchema.parse(JSON.parse(runRaw))
    expect(runData).toMatchObject({
      ready: true,
      cached: false,
      modelId: 'lung_nodules',
      segmentationRef: 'seg_adv_001@1',
    })
    expect(runData.session?.readOnly).toBe(true)
    expect(runData.session?.exportAllowed).toBe(false)
    expect(runData.session?.assistantEnabled).toBe(false)
    expect(runData.surfaces).toHaveLength(1)
    expect(runData.surfaces[0]).toMatchObject({
      segmentId: 'lung_nodules',
      volumeMl: 14.2,
      maxDiameterMm: 28.4,
    })
    expect(probe.snapshot().writeCount).toBe(0)
    expect(importCalls).toHaveLength(1)
    expect(advisoryCalls).toHaveLength(1)
    expect(recorder.closeCalls.length).toBeGreaterThanOrEqual(1)

    // 3. Subsequent GET and POST hit Zone 2 advisory cache without re-running AI inference
    const cachedGet = medicalSpatialClinicalAiAdvisoryResponseSchema.parse(await (await runtime.app.request(
      `/api/medical-spatial/v1/studies/${studyId}/ai-advisory?modelId=lung_nodules`,
      { method: 'GET', headers: headersWithRole(doctor, false) },
    )).json())
    expect(cachedGet.ready).toBe(true)
    expect(cachedGet.cached).toBe(true)
    expect(cachedGet.session?.readOnly).toBe(true)
    expect(advisoryCalls).toHaveLength(1)

    const cachedPost = medicalSpatialClinicalAiAdvisoryResponseSchema.parse(await (await runtime.app.request(
      `/api/medical-spatial/v1/studies/${studyId}/ai-advisory`,
      {
        method: 'POST',
        headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: 'lung_nodules' }),
      },
    )).json())
    expect(cachedPost.ready).toBe(true)
    expect(cachedPost.cached).toBe(true)
    expect(advisoryCalls).toHaveLength(1)

    // 3b. Forced regeneration revokes prior tracked readOnly leases on the advisory workspace
    const priorLeaseId = cachedGet.session!.leaseId
    const forcedPost = medicalSpatialClinicalAiAdvisoryResponseSchema.parse(await (await runtime.app.request(
      `/api/medical-spatial/v1/studies/${studyId}/ai-advisory`,
      {
        method: 'POST',
        headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: 'lung_nodules', force: true }),
      },
    )).json())
    expect(forcedPost.ready).toBe(true)
    expect(forcedPost.cached).toBe(false)
    expect(advisoryCalls).toHaveLength(2)
    expect(advisoryCalls[1]?.runNonce).toMatch(/^force-/)
    expect((await runtime.app.request(
      `/api/medical-spatial/v1/leases/${priorLeaseId}/renew`,
      { method: 'POST', headers: headersWithRole(doctor) },
    )).status).toBe(404)

    // 4. Unauthorized role -> 403 on both GET and POST
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
    expect((await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/ai-advisory`, {
      method: 'GET',
      headers: headersWithRole(registrar, false),
    })).status).toBe(403)
    expect((await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/ai-advisory`, {
      method: 'POST',
      headers: headersWithRole(registrar),
    })).status).toBe(403)

    // 5. Disabling pluginWriteBusinessDb blocks POST /ai-advisory with 403 DEPLOYMENT_POLICY_DISABLED
    expect((await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: administrator,
        'idempotency-key': `ms-adv-policy-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(administrator),
      },
      body: JSON.stringify({ pluginWriteBusinessDb: false }),
    })).status).toBe(200)
    const blockedPolicy = await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(doctor), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(blockedPolicy.status).toBe(403)
    expect(apiErrorSchema.parse(await blockedPolicy.json()).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')

    // 6. Restore policy and reset Epoch -> old studyId returns 404
    expect((await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: administrator,
        'idempotency-key': `ms-adv-policy-restore-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(administrator),
      },
      body: JSON.stringify({ pluginWriteBusinessDb: true }),
    })).status).toBe(200)
    expect((await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      mutation(administrator, {}),
    )).status).toBe(200)
    const doctorAfterReset = await signIn(runtime, 'doctor@demo.clinmesh.local')
    expect((await runtime.app.request(`/api/medical-spatial/v1/studies/${studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(doctorAfterReset), 'content-type': 'application/json' },
      body: '{}',
    })).status).toBe(404)

    // 7. Non-CT study -> 409 IMAGING_STUDY_UNAVAILABLE
    const xr = await bootClinicalImagingRuntime({ examCode: 'chest-radiograph' })
    const xrResp = await xr.runtime.app.request(`/api/medical-spatial/v1/studies/${xr.studyId}/ai-advisory`, {
      method: 'POST',
      headers: headersWithRole(xr.doctor),
    })
    expect(xrResp.status).toBe(409)
    expect(apiErrorSchema.parse(await xrResp.json()).error.code).toBe('IMAGING_STUDY_UNAVAILABLE')

    // 8. Concurrent forced advisory runs while an initial run is active serialize strictly (max 1 writable run at a time)
    let activeAdvisoryRuns = 0
    let maxConcurrentAdvisoryRuns = 0
    let releaseFirstRun!: () => void
    const firstRunEntered = new Promise<void>(resolve => { releaseFirstRun = resolve })
    let finishFirstRun!: () => void
    const firstRunGate = new Promise<void>(resolve => { finishFirstRun = resolve })
    let seqRunCount = 0

    const concurrent = await bootClinicalImagingRuntime({
      onAdvisoryRun: async (input) => {
        seqRunCount += 1
        const thisRun = seqRunCount
        activeAdvisoryRuns += 1
        maxConcurrentAdvisoryRuns = Math.max(maxConcurrentAdvisoryRuns, activeAdvisoryRuns)
        try {
          if (thisRun === 1) {
            releaseFirstRun()
            await firstRunGate
          } else {
            await new Promise(resolve => setTimeout(resolve, 15))
          }
          return {
            modelId: input.modelId,
            modelDisplayName: '肺结节与肺实质检测 (Dataset 913)',
            backend: 'heuristic-smoke',
            deviceUsed: 'cpu',
            segmentationRef: `seg_adv_seq_${thisRun}@1`,
            surfaces: [{
              segmentId: 'lung_nodules',
              label: '右肺占位参考区',
              meshRef: `mesh_adv_seq_${thisRun}@1`,
              binaryGeometryAssetId: `asset-msbg-seq-${thisRun}`,
              triangleCount: 1240,
              surfaceAreaMm2: 980.5,
              volumeMl: 14.2,
              maxDiameterMm: 28.4,
              boundsLPS: [-30, -10, -20, 0, 10, 30],
            }],
          }
        } finally {
          activeAdvisoryRuns -= 1
        }
      },
    })

    const initialReq = concurrent.runtime.app.request(`/api/medical-spatial/v1/studies/${concurrent.studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(concurrent.doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'lung_nodules' }),
    })
    await firstRunEntered
    const forcedReqA = concurrent.runtime.app.request(`/api/medical-spatial/v1/studies/${concurrent.studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(concurrent.doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'lung_nodules', force: true }),
    })
    const forcedReqB = concurrent.runtime.app.request(`/api/medical-spatial/v1/studies/${concurrent.studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(concurrent.doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'lung_nodules', force: true }),
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    finishFirstRun()

    const [res0, resA, resB] = await Promise.all([initialReq, forcedReqA, forcedReqB])
    expect(res0.status).toBe(200)
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    expect(maxConcurrentAdvisoryRuns).toBe(1)
    expect(seqRunCount).toBe(3)

    // 9. Normal POST arriving while a force: true run is active on an already-cached study waits for the forced run
    //    instead of opening a competing readOnly Core on stale advisory-meta.json, AND slow runs renew their internal lease.
    let releaseForcedRun!: () => void
    const forcedRunEntered = new Promise<void>(resolve => { releaseForcedRun = resolve })
    let finishForcedRun!: () => void
    const forcedRunGate = new Promise<void>(resolve => { finishForcedRun = resolve })
    let cachedRunSeq = 0
    let readOnlyAcquiredDuringWritable = false
    let writableActive = false

    const baseRecorder = createFakeStudioRuntimeRecorder()
    const guardedFactory: MedicalSpatialRuntimeFactory = async (factoryOpts) => {
      const inner = await baseRecorder.factory(factoryOpts)
      return {
        ...inner,
        async acquire(openOpts) {
          if (openOpts.readOnly === true && writableActive) {
            readOnlyAcquiredDuringWritable = true
          }
          return inner.acquire(openOpts)
        },
      }
    }
    const heartbeatAndRace = await bootClinicalImagingRuntime({
      leaseTtlMs: 90,
      recorder: {
        ...baseRecorder,
        factory: guardedFactory,
      },
      onAdvisoryRun: async (input) => {
        cachedRunSeq += 1
        const seq = cachedRunSeq
        writableActive = true
        try {
          if (seq === 2) {
            releaseForcedRun()
            // Hold longer than leaseTtlMs (90 ms) so internal lease heartbeat must renewLease at least once.
            await forcedRunGate
            await new Promise(resolve => setTimeout(resolve, 110))
          }
          return {
            modelId: input.modelId,
            modelDisplayName: '肺结节与肺实质检测 (Dataset 913)',
            backend: 'heuristic-smoke',
            deviceUsed: 'cpu',
            segmentationRef: `seg_adv_hb_${seq}@1`,
            surfaces: [{
              segmentId: 'lung_nodules',
              label: '右肺占位参考区',
              meshRef: `mesh_adv_hb_${seq}@1`,
              binaryGeometryAssetId: `asset-msbg-hb-${seq}`,
              triangleCount: 1240,
              surfaceAreaMm2: 980.5,
              volumeMl: 14.2,
              maxDiameterMm: 28.4,
              boundsLPS: [-30, -10, -20, 0, 10, 30],
            }],
          }
        } finally {
          writableActive = false
        }
      },
    })

    // Seed advisory-meta.json on disk first
    const seedRes = await heartbeatAndRace.runtime.app.request(`/api/medical-spatial/v1/studies/${heartbeatAndRace.studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(heartbeatAndRace.doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'lung_nodules' }),
    })
    expect(seedRes.status).toBe(200)
    const renewCountBeforeForced = baseRecorder.renewCalls.length

    // Start forced regeneration, then fire a normal POST while advisory-meta.json is still on disk
    const forcedSlowReq = heartbeatAndRace.runtime.app.request(`/api/medical-spatial/v1/studies/${heartbeatAndRace.studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(heartbeatAndRace.doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'lung_nodules', force: true }),
    })
    await forcedRunEntered
    const normalWhileForcedReq = heartbeatAndRace.runtime.app.request(`/api/medical-spatial/v1/studies/${heartbeatAndRace.studyId}/ai-advisory`, {
      method: 'POST',
      headers: { ...headersWithRole(heartbeatAndRace.doctor), 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'lung_nodules' }),
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    finishForcedRun()

    const [forcedSlowRes, normalWhileForcedRes] = await Promise.all([forcedSlowReq, normalWhileForcedReq])
    expect(forcedSlowRes.status).toBe(200)
    expect(normalWhileForcedRes.status).toBe(200)
    expect(readOnlyAcquiredDuringWritable).toBe(false)
    expect(baseRecorder.renewCalls.length).toBeGreaterThan(renewCountBeforeForced)
    const normalData = medicalSpatialClinicalAiAdvisoryResponseSchema.parse(await normalWhileForcedRes.json())
    expect(normalData.segmentationRef).toBe('seg_adv_hb_2@1')

    // 10. Cross-restart forced runs generate distinct unique runNonce values (never colliding on force-1),
    //     and computeMsbgMaxDiameterMm measures true 3D surface diameter (10 mm sphere -> 10.0 mm, NOT 17.3 mm bbox diagonal).
    expect(advisoryCalls[1]?.runNonce).toMatch(/^force-[a-f0-9]{16}$/)
    expect(concurrent.advisoryCalls[1]?.runNonce).toMatch(/^force-[a-f0-9]{16}$/)
    expect(advisoryCalls[1]?.runNonce).not.toBe(concurrent.advisoryCalls[1]?.runNonce)

    // Build an MSBG v1 buffer with 600 points on a sphere of radius 5 mm (diameter 10 mm; bbox diagonal would be 17.32 mm)
    const sphereVertexCount = 600
    const sphereBuf = new ArrayBuffer(24 + sphereVertexCount * 12)
    const sdv = new DataView(sphereBuf)
    sdv.setUint8(0, 0x4d); sdv.setUint8(1, 0x53); sdv.setUint8(2, 0x42); sdv.setUint8(3, 0x47)
    sdv.setUint32(4, 1, true)
    sdv.setUint32(8, sphereVertexCount, true)
    sdv.setUint32(12, 0, true)
    sdv.setUint32(16, 3, true)
    sdv.setUint32(20, 0, true)
    const golden = Math.PI * (3 - Math.sqrt(5))
    for (let i = 0; i < sphereVertexCount; i += 1) {
      const y = 1 - (i / (sphereVertexCount - 1)) * 2
      const r = Math.sqrt(Math.max(0, 1 - y * y))
      const theta = golden * i
      const off = 24 + i * 12
      sdv.setFloat32(off, 5 * r * Math.cos(theta), true)
      sdv.setFloat32(off + 4, 5 * y, true)
      sdv.setFloat32(off + 8, 5 * r * Math.sin(theta), true)
    }
    const measuredDiameter = computeMsbgMaxDiameterMm(new Uint8Array(sphereBuf))
    expect(measuredDiameter).not.toBeNull()
    expect(measuredDiameter!).toBeGreaterThan(9.9)
    expect(measuredDiameter!).toBeLessThan(10.05)
    expect(computeMsbgMaxDiameterMm(new Uint8Array([1, 2, 3, 4]))).toBeNull()
  })

  it('rejects non-CT studies (chest-radiograph) with 409 and rejects CT bridge when Python worker is missing', async () => {
    // 1. Non-CT study (chest-radiograph) -> 409 IMAGING_STUDY_UNAVAILABLE without touching sidecar
    const xr = await bootClinicalImagingRuntime({ examCode: 'chest-radiograph' })
    const xrResp = await xr.runtime.app.request(`/api/medical-spatial/v1/studies/${xr.studyId}/sessions`, {
      method: 'POST',
      headers: headersWithRole(xr.doctor),
    })
    expect(xrResp.status).toBe(409)
    expect(apiErrorSchema.parse(await xrResp.json()).error.code).toBe('IMAGING_STUDY_UNAVAILABLE')
    expect(xr.importCalls).toHaveLength(0)
    expect(xr.recorder.acquireCalls).toHaveLength(0)

    // 2. Python Spatial Worker missing -> 503 PYTHON_WORKER_MISSING
    const noPy = await bootClinicalImagingRuntime({ simulatedPythonWorkerAvailable: false })
    const noPyResp = await noPy.runtime.app.request(`/api/medical-spatial/v1/studies/${noPy.studyId}/sessions`, {
      method: 'POST',
      headers: headersWithRole(noPy.doctor),
    })
    expect(noPyResp.status).toBe(503)
    const noPyBody = apiErrorSchema.parse(await noPyResp.json())
    expect(noPyBody.error.code).toBe('MEDICAL_SPATIAL_UNAVAILABLE')
    expect(noPyBody.error.reason).toBe('PYTHON_WORKER_MISSING')
    expect(noPy.importCalls).toHaveLength(0)
  })

  it('imports DICOM bytes through loopback Core HTTP upload session and sanitizes upstream filesystem paths on failure', async () => {
    const dir = await makeTempDir('clinmesh-ms-core-http-')
    const slice1 = join(dir, 'slice-001.dcm')
    const slice2 = join(dir, 'slice-002.dcm')
    await writeFile(slice1, Buffer.from('DICM-SLICE-1'))
    await writeFile(slice2, Buffer.from('DICM-SLICE-2'))

    const receivedRequests: Array<{ method: string; url: string; fileName?: string; byteLength?: number }> = []
    let failOnUpload = false
    let jobPollCount = 0

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/'
      const method = req.method ?? 'GET'
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const rawBody = Buffer.concat(chunks)
      const fileNameHeader = req.headers['x-ms-file-name']
      receivedRequests.push({
        method,
        url,
        ...(typeof fileNameHeader === 'string' ? { fileName: fileNameHeader } : {}),
        byteLength: rawBody.byteLength,
      })

      res.setHeader('Content-Type', 'application/json')
      if (url === '/v1/operations/project.list') {
        res.end(JSON.stringify({ ok: true, data: { items: [] } }))
        return
      }
      if (url === '/v1/operations/project.create') {
        res.end(JSON.stringify({ ok: true, data: { projectId: 'clinical-study' } }))
        return
      }
      if (url === '/v1/uploads') {
        if (failOnUpload) {
          res.statusCode = 500
          res.end(JSON.stringify({
            ok: false,
            error: {
              code: 'UPLOAD_FAILED',
              message: 'Cannot write under C:\\secret\\private\\upload-dir',
            },
          }))
          return
        }
        res.end(JSON.stringify({ ok: true, data: { uploadSessionId: 'up_test_001' } }))
        return
      }
      if (url.startsWith('/v1/uploads/up_test_001/files')) {
        res.end(JSON.stringify({ ok: true, data: { stored: true } }))
        return
      }
      if (url === '/v1/operations/study.import') {
        res.end(JSON.stringify({ ok: true, jobId: 'job_import_001' }))
        return
      }
      if (url.startsWith('/v1/jobs/job_import_001')) {
        jobPollCount += 1
        if (jobPollCount === 1) {
          res.end(JSON.stringify({ ok: true, data: { status: 'running', result: null, error: null } }))
          return
        }
        res.end(JSON.stringify({
          ok: true,
          data: {
            status: 'succeeded',
            result: { volume: { id: 'vol_core_001', revision: 1 } },
            error: null,
          },
        }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }))
    })
    httpServers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Expected TCP port')
    const origin = `http://127.0.0.1:${address.port}`

    const imported = await importCtDicomFilesToCore({
      origin,
      workspaceId: 'ws_1',
      projectId: 'clinical-study',
      sessionToken: 'ms_tok_loopback',
      studyCacheKey: 'cachekey001',
      dicomFiles: [
        { fileName: '00001.dcm', filePath: slice1, bytes: 12, sha256: '0'.repeat(64) },
        { fileName: '00002.dcm', filePath: slice2, bytes: 12, sha256: '1'.repeat(64) },
      ],
    })
    expect(imported).toEqual({
      projectId: 'clinical-study',
      volumeRef: 'vol_core_001@1',
    })
    expect(receivedRequests.map(r => `${r.method} ${r.url.split('?')[0]}`)).toEqual([
      'POST /v1/operations/project.list',
      'POST /v1/operations/project.create',
      'POST /v1/uploads',
      'POST /v1/uploads/up_test_001/files',
      'POST /v1/uploads/up_test_001/files',
      'POST /v1/operations/study.import',
      'GET /v1/jobs/job_import_001',
      'GET /v1/jobs/job_import_001',
    ])

    // Upstream error containing Windows filesystem path is sanitized before surfacing.
    failOnUpload = true
    await expect(importCtDicomFilesToCore({
      origin,
      workspaceId: 'ws_1',
      projectId: 'clinical-study',
      sessionToken: 'ms_tok_loopback',
      studyCacheKey: 'cachekey002',
      dicomFiles: [
        { fileName: '00001.dcm', filePath: slice1, bytes: 12, sha256: '0'.repeat(64) },
      ],
    })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error)
      expect(containsLocalFilesystemPath((error as Error).message)).toBe(false)
      return true
    })
  })

  it('retries transient retryable 5xx slice staging failures (e.g. Windows session.json rename contention) with intact bytes', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'clinmesh-ms-retry-'))
    tempDirs.push(tempDir)
    const slice1Bytes = Buffer.from('DICM-SLICE-01-PAYLOAD')
    const slice2Bytes = Buffer.from('DICM-SLICE-02-PAYLOAD')
    const slice1 = join(tempDir, '00001.dcm')
    const slice2 = join(tempDir, '00002.dcm')
    await writeFile(slice1, slice1Bytes)
    await writeFile(slice2, slice2Bytes)

    const attemptsByFile = new Map<string, number>()
    const committedByFile = new Map<string, Buffer>()

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/'
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const rawBody = Buffer.concat(chunks)
      res.setHeader('Content-Type', 'application/json')

      if (url === '/v1/operations/project.list') {
        res.end(JSON.stringify({ ok: true, data: { items: [{ projectId: 'clinical-study' }] } }))
        return
      }
      if (url === '/v1/uploads') {
        res.end(JSON.stringify({ ok: true, data: { uploadSessionId: 'up_retry_001' } }))
        return
      }
      if (url.startsWith('/v1/uploads/up_retry_001/files')) {
        const parsedUrl = new URL(url, 'http://127.0.0.1')
        const fileName = parsedUrl.searchParams.get('fileName') ?? ''
        const attempt = (attemptsByFile.get(fileName) ?? 0) + 1
        attemptsByFile.set(fileName, attempt)

        // Simulate transient Windows renameSync EPERM/EBUSY on the first 2 attempts of slice 2.
        if (fileName === '00002.dcm' && attempt <= 2) {
          res.statusCode = 500
          res.end(JSON.stringify({
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Failed to stream uploaded file to staging area.',
              retryable: true,
            },
          }))
          return
        }
        committedByFile.set(fileName, rawBody)
        res.end(JSON.stringify({ ok: true, data: { file: { fileName }, duplicate: false } }))
        return
      }
      if (url === '/v1/operations/study.import') {
        res.end(JSON.stringify({ ok: true, data: { volume: { id: 'vol_retry_001', revision: 1 } } }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }))
    })
    httpServers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Expected TCP port')
    const origin = `http://127.0.0.1:${address.port}`

    const imported = await importCtDicomFilesToCore({
      origin,
      workspaceId: 'ws_retry',
      projectId: 'clinical-study',
      sessionToken: 'ms_tok_retry',
      studyCacheKey: 'retrykey001',
      dicomFiles: [
        { fileName: '00001.dcm', filePath: slice1, bytes: slice1Bytes.byteLength, sha256: '0'.repeat(64) },
        { fileName: '00002.dcm', filePath: slice2, bytes: slice2Bytes.byteLength, sha256: '1'.repeat(64) },
      ],
    })

    expect(imported).toEqual({
      projectId: 'clinical-study',
      volumeRef: 'vol_retry_001@1',
    })
    expect(attemptsByFile.get('00001.dcm')).toBe(1)
    expect(attemptsByFile.get('00002.dcm')).toBe(3)
    expect(committedByFile.get('00001.dcm')?.equals(slice1Bytes)).toBe(true)
    expect(committedByFile.get('00002.dcm')?.equals(slice2Bytes)).toBe(true)
  })

  it('passes safe AI weight/GPU/proxy env vars to headless worker while blocking ClinMesh secrets', () => {
    const built = buildMedicalSpatialWorkerEnv({
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\demo',
      TOTALSEG_WEIGHTS_PATH: 'D:\\weights\\totalseg',
      TOTALSEG_HOME_DIR: 'D:\\weights\\home',
      CUDA_VISIBLE_DEVICES: '0',
      TORCH_HOME: 'D:\\cache\\torch',
      HF_ENDPOINT: 'https://hf-mirror.example',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '127.0.0.1,localhost',
      MS_WORKER_COMMAND: 'python-from-env',
      BETTER_AUTH_SECRET: 'super-secret-auth',
      OPENAI_API_KEY: 'sk-secret',
      DATABASE_URL: 'file:.data/secret.sqlite',
      CLINMESH_MEDICAL_SPATIAL_ROOT: 'E:\\secret',
    }, { hasExplicitWorkerCommand: true })

    expect(built.TOTALSEG_WEIGHTS_PATH).toBe('D:\\weights\\totalseg')
    expect(built.TOTALSEG_HOME_DIR).toBe('D:\\weights\\home')
    expect(built.CUDA_VISIBLE_DEVICES).toBe('0')
    expect(built.TORCH_HOME).toBe('D:\\cache\\torch')
    expect(built.HF_ENDPOINT).toBe('https://hf-mirror.example')
    expect(built.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(built.NO_PROXY).toBe('127.0.0.1,localhost')
    expect(built.PYTHONUTF8).toBe('1')
    expect(built.PYTHONIOENCODING).toBe('utf-8')
    expect(built.MS_WORKER_COMMAND).toBeUndefined()
    expect(built.BETTER_AUTH_SECRET).toBeUndefined()
    expect(built.OPENAI_API_KEY).toBeUndefined()
    expect(built.DATABASE_URL).toBeUndefined()
    expect(built.CLINMESH_MEDICAL_SPATIAL_ROOT).toBeUndefined()
  })

  it('proxies allowlisted Core routes with Range 206, enforces lease ownership, blocks non-allowlisted paths, and enforces local-file-export policy', async () => {
    const coreServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/'
      const token = req.headers['x-ms-session']
      if (typeof token !== 'string' || !token.startsWith('ms_tok_')) {
        res.statusCode = 401
        res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Core token' } }))
        return
      }
      if (url.startsWith('/v1/assets/vol-bytes')) {
        const range = req.headers.range
        res.statusCode = range ? 206 : 200
        res.setHeader('Content-Type', 'application/octet-stream')
        res.setHeader('Accept-Ranges', 'bytes')
        res.setHeader('Content-Length', '4')
        if (range) res.setHeader('Content-Range', 'bytes 0-3/8')
        res.end(Buffer.from([1, 2, 3, 4]))
        return
      }
      if (url === '/v1/operations/project.create') {
        res.statusCode = 403
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Read-only lease' } }))
        return
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { path: url } }))
    })
    httpServers.push(coreServer)
    await new Promise<void>(resolve => coreServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = coreServer.address()
    if (addr === null || typeof addr === 'string') throw new Error('Expected TCP port')
    const coreOrigin = `http://127.0.0.1:${addr.port}`

    const recorder = createFakeStudioRuntimeRecorder({ forceBadOrigin: coreOrigin })
    const { runtime } = await bootRuntime({
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
      medicalSpatial: { runtimeFactory: recorder.factory },
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')

    const created = medicalSpatialSessionResponseSchema.parse(await (await runtime.app.request(
      '/api/medical-spatial/v1/sessions',
      {
        method: 'POST',
        headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
        body: '{}',
      },
    )).json())

    // 1. Range 206 asset read passes through with server-injected X-MS-Session
    const rangeRes = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/assets/vol-bytes?workspaceId=${created.workspaceId}`,
      {
        method: 'GET',
        headers: {
          ...headersWithRole(doctorCookie, false),
          range: 'bytes=0-3',
        },
      },
    )
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('content-range')).toBe('bytes 0-3/8')
    expect(rangeRes.headers.get('content-length')).toBe('4')
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))

    // 2. Core HTTP 403 passes straight through to the caller
    const forbiddenOp = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/operations/project.create`,
      {
        method: 'POST',
        headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: created.workspaceId, input: { projectId: 'p1', name: 'P1' } }),
      },
    )
    expect(forbiddenOp.status).toBe(403)

    // 3. Cross-user access to doctor's lease proxy -> 403
    const crossUser = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/health`,
      { method: 'GET', headers: headersWithRole(adminCookie, false) },
    )
    expect(crossUser.status).toBe(403)

    // 4. Non-allowlisted Core admin route -> 403
    const blockedShutdown = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/admin/shutdown`,
      { method: 'POST', headers: headersWithRole(doctorCookie) },
    )
    expect(blockedShutdown.status).toBe(403)

    // 5. Turning off localFileExport blocks /v1/projects/:id/export with 403 DEPLOYMENT_POLICY_DISABLED
    expect((await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `ms-exp-policy-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(adminCookie),
      },
      body: JSON.stringify({ localFileExport: false }),
    })).status).toBe(200)

    const blockedExport = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/projects/p1/export`,
      {
        method: 'POST',
        headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: created.workspaceId }),
      },
    )
    expect(blockedExport.status).toBe(403)
    expect(apiErrorSchema.parse(await blockedExport.json()).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')
  })

  it('streams binary uploads with 413 guard, narrows Core operations, enforces SSE headers & dynamic write policy, supports forceReconnect, and sanitizes stderr ring buffer (#1166)', async () => {
    let seenImportHeaders: Record<string, string | string[] | undefined> = {}
    let seenImportBytes: Buffer = Buffer.alloc(0)
    const coreServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/'
      const token = req.headers['x-ms-session']
      if (typeof token !== 'string' || !token.startsWith('ms_tok_')) {
        res.statusCode = 401
        res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Core token' } }))
        return
      }
      if (url.startsWith('/v1/projects/import')) {
        seenImportHeaders = { ...req.headers }
        const chunks: Buffer[] = []
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        }
        seenImportBytes = Buffer.concat(chunks)
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, data: { projectId: 'imported-proj', bytes: seenImportBytes.length } }))
        return
      }
      if (url.startsWith('/v1/events')) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/event-stream')
        res.end(`id: evt-1\nevent: job.updated\ndata: {"lastEventId":${JSON.stringify(req.headers['last-event-id'] ?? null)}}\n\n`)
        return
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true, data: { path: url } }))
    })
    httpServers.push(coreServer)
    await new Promise<void>(resolve => coreServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = coreServer.address()
    if (addr === null || typeof addr === 'string') throw new Error('Expected TCP port')
    const coreOrigin = `http://127.0.0.1:${addr.port}`

    const recorder = createFakeStudioRuntimeRecorder({ forceBadOrigin: coreOrigin })
    const { runtime } = await bootRuntime({
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'medical-spatial'],
      medicalSpatial: {
        config: { maxProxyBodyBytes: 1_024 },
        runtimeFactory: recorder.factory,
      },
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')

    const created = medicalSpatialSessionResponseSchema.parse(await (await runtime.app.request(
      '/api/medical-spatial/v1/sessions',
      {
        method: 'POST',
        headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
        body: '{}',
      },
    )).json())

    // 1. Streaming binary .msproj.tar import preserves Idempotency-Key & archive headers
    const tarBytes = new Uint8Array([0x75, 0x73, 0x74, 0x61, 0x72, 0x00, 0x30, 0x30])
    const importRes = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/projects/import?workspaceId=${created.workspaceId}`,
      {
        method: 'POST',
        headers: {
          ...headersWithRole(doctorCookie),
          'content-type': 'application/x-tar',
          'idempotency-key': 'idem-tar-upload-01',
          'x-ms-duplicate-strategy': 'rename',
          'x-ms-project-name': 'ImportedResearch',
        },
        body: tarBytes,
      },
    )
    expect(importRes.status).toBe(200)
    expect(seenImportHeaders['idempotency-key']).toBe('idem-tar-upload-01')
    expect(seenImportHeaders['x-ms-duplicate-strategy']).toBe('rename')
    expect(seenImportHeaders['x-ms-project-name']).toBe('ImportedResearch')
    expect(new Uint8Array(seenImportBytes)).toEqual(tarBytes)

    // 2. Oversized payload hits 413 PAYLOAD_TOO_LARGE before forwarding to Core
    const oversized = new Uint8Array(2_048).fill(7)
    const tooLargeRes = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/projects/import?workspaceId=${created.workspaceId}`,
      {
        method: 'POST',
        headers: {
          ...headersWithRole(doctorCookie),
          'content-type': 'application/x-tar',
          'content-length': String(oversized.byteLength),
        },
        body: oversized,
      },
    )
    expect(tooLargeRes.status).toBe(413)
    expect(apiErrorSchema.parse(await tooLargeRes.json()).error.code).toBe('PAYLOAD_TOO_LARGE')

    // 3. SSE stream forwards Last-Event-ID and forces X-Accel-Buffering: no
    const sseRes = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/events?workspaceId=${created.workspaceId}`,
      {
        method: 'GET',
        headers: {
          ...headersWithRole(doctorCookie, false),
          accept: 'text/event-stream',
          'last-event-id': 'evt-0',
        },
      },
    )
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no')
    expect(await sseRes.text()).toContain('"lastEventId":"evt-0"')

    // 4. Narrowed Core operation allowlist blocks dangerous operations with 403
    for (const blockedOp of [
      'workspace.restore',
      'workspace.inspectBackup',
      'exec.run',
      'probe.read',
      'comment.send',
    ]) {
      const blockedRes = await runtime.app.request(
        `${created.coreProxyBasePath}/v1/operations/${blockedOp}`,
        {
          method: 'POST',
          headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceId: created.workspaceId, input: {} }),
        },
      )
      expect(blockedRes.status, `Operation ${blockedOp} must be blocked`).toBe(403)
    }

    // 5. Dynamic pluginWriteBusinessDb=false immediately blocks writes on an existing writable lease while keeping reads working
    expect((await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `ms-write-policy-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(adminCookie),
      },
      body: JSON.stringify({ pluginWriteBusinessDb: false }),
    })).status).toBe(200)

    const blockedWrite = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/operations/project.create`,
      {
        method: 'POST',
        headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: created.workspaceId, input: { projectId: 'p2', name: 'P2' } }),
      },
    )
    expect(blockedWrite.status).toBe(403)
    expect(apiErrorSchema.parse(await blockedWrite.json()).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')

    const allowedRead = await runtime.app.request(
      `${created.coreProxyBasePath}/v1/operations/project.list`,
      {
        method: 'POST',
        headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: created.workspaceId, input: {} }),
      },
    )
    expect(allowedRead.status).toBe(200)

    // Restore pluginWriteBusinessDb=true and verify forceReconnect closes and re-acquires the workspace
    expect((await runtime.app.request('/api/his/v1/admin/deployment-policy', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `ms-write-policy-restore-${randomUUID()}`,
        origin: ORIGIN,
        ...practitionerRoleHeader(adminCookie),
      },
      body: JSON.stringify({ pluginWriteBusinessDb: true }),
    })).status).toBe(200)

    const closeBefore = recorder.closeCalls.length
    const reconnectRes = await runtime.app.request('/api/medical-spatial/v1/sessions', {
      method: 'POST',
      headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
      body: JSON.stringify({ forceReconnect: true }),
    })
    expect(reconnectRes.status).toBe(201)
    expect(recorder.closeCalls.length).toBeGreaterThan(closeBefore)

    // 6. Read-only research lease blocks exports & P1 write operators at proxy boundary (403)
    const roSession = medicalSpatialSessionResponseSchema.parse(await (await runtime.app.request(
      '/api/medical-spatial/v1/sessions',
      {
        method: 'POST',
        headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
        body: JSON.stringify({ readOnly: true }),
      },
    )).json())
    for (const roBlockedOp of [
      'export.volumeNifti',
      'export.nifti',
      'segmentation.morphology',
      'spatial.register',
      'spatial.distance',
    ]) {
      const roRes = await runtime.app.request(
        `${roSession.coreProxyBasePath}/v1/operations/${roBlockedOp}`,
        {
          method: 'POST',
          headers: { ...headersWithRole(doctorCookie), 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceId: roSession.workspaceId, input: {} }),
        },
      )
      expect(roRes.status, `Read-only lease must reject ${roBlockedOp}`).toBe(403)
    }

    // 7. SanitizedDiagnosticRingBuffer bounds line count and redacts local paths & tokens (incl. ms_tok_*)
    const ring = new SanitizedDiagnosticRingBuffer(3)
    ring.pushChunk('line-1 ok\n')
    ring.pushChunk('Error reading C:\\Users\\secret\\patient.dcm with ms_tok_abc123\n')
    ring.pushChunk('Auth token ms_tok_secret987654 rejected\n')
    ring.pushChunk('line-4 ok\n')
    ring.flush()
    const snapshot = ring.snapshot()
    expect(snapshot).toHaveLength(3)
    expect(snapshot.join('\n')).not.toContain('C:\\Users\\secret')
    expect(snapshot.join('\n')).not.toContain('ms_tok_')
    expect(containsLocalFilesystemPath(snapshot.join('\n'))).toBe(false)
    expect(snapshot[2]).toBe('line-4 ok')
  })
})
