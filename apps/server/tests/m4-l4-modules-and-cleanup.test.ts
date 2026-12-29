import { randomUUID } from 'node:crypto'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { capabilityStatementSchema, fhirBundleSchema, operationOutcomeSchema } from '@clinmesh/contracts/fhir'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ModuleGraphError,
  ModuleHost,
  OptionalModuleLoader,
  getClinMeshModuleCatalogEntry,
  getTablesByOwner,
  NON_OPTIONAL_MODULE_IDS,
  type FhirRepository,
  type ModuleDefinition,
  WorkspaceRepository,
} from '../src/kernel/index.ts'
import {
  AGENT_RUNTIME_PORT,
  createAgentRuntimeModule,
  createOperationClient,
  createVisibleCaseReader,
  type AgentRuntimePort,
} from '../src/modules/agent-runtime/index.ts'
import { CASE_SIMULATION_PORT, type CaseSimulationPort } from '../src/modules/case-simulation/index.ts'
import {
  CANONICAL_MODULE_CATALOG,
} from '../src/modules/data-governance/index.ts'
import {
  FHIR_INTEROP_PORT,
  createCapabilityStatement,
  createFhirExposurePolicy,
  createFhirInteropModule,
  type FhirInteropPort,
} from '../src/modules/fhir-interop/index.ts'
import { HOSPITAL_CATALOG_PORT, type HospitalCatalogPort } from '../src/modules/hospital-catalog/index.ts'
import { IDENTITY_PORT, type IdentityPort } from '../src/modules/identity/index.ts'
import { INPATIENT_PORT, type InpatientPort } from '../src/modules/inpatient/index.ts'
import { OUTPATIENT_PORT, type OutpatientPort } from '../src/modules/outpatient/index.ts'
import {
  VOICE_PORT,
  createVoiceModule,
  type VoicePort,
} from '../src/modules/voice/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function stubModule<T>(
  id: ModuleDefinition['id'],
  layer: ModuleDefinition['layer'],
  tier: ModuleDefinition['tier'],
  requires: ModuleDefinition['requires'],
  token: NonNullable<ModuleDefinition['providesPorts']>[number],
  impl: T,
): ModuleDefinition {
  return {
    id,
    layer,
    tier,
    worlds: getClinMeshModuleCatalogEntry(id).worlds,
    requires,
    providesPorts: [token],
    register(context) {
      context.ports.register(token, impl, { providerModuleId: id })
    },
  }
}

function createStubAgentRuntimePort(): { port: AgentRuntimePort; closedCount: () => number } {
  let closed = 0
  let attachedClientCount = 0
  const port: AgentRuntimePort = {
    agentSessions: {
      providers: {
        serverDefaultStatus: { configured: false },
        localProvidersEnabled: false,
        getCatalog: () => ({ providers: [] }),
        testConnection: async () => ({ ok: true }),
      },
      listClinicianSessions: async () => [],
      searchClinicianSessions: async () => ({ query: '', matches: [] }),
      listClinicalEntitiesForScope: () => ({ encounterId: null, caseId: null, entities: [] }),
      runStandaloneSideChatQuestion: async () => { throw new Error('stub') },
      listClinicianMemories: async () => [],
      createClinicianMemory: async () => [],
      updateClinicianMemory: async () => [],
      deleteClinicianMemory: async () => [],
      createClinicianSession: async () => { throw new Error('stub') },
      getClinicianSession: async () => { throw new Error('stub') },
      assertClinicianSessionAccess: async () => undefined,
      getClinicianSessionContext: async () => { throw new Error('stub') },
      getClinicianModelCallDetail: async () => { throw new Error('stub') },
      getCompletedWidgetContent: async () => { throw new Error('stub') },
      getCompletedWidgetForPromotion: async () => { throw new Error('stub') },
      updateClinicianSession: async () => { throw new Error('stub') },
      deleteClinicianSession: async () => undefined,
      sendClinicianMessage: async () => { throw new Error('stub') },
      recallQueuedClinicianInput: async () => ({}),
      compactClinicianSession: async () => { throw new Error('stub') },
      resetClinicianSession: async () => { throw new Error('stub') },
      runSideChatQuestion: async () => { throw new Error('stub') },
      listClinicalEntities: async () => ({ encounterId: null, caseId: null, entities: [] }),
      exportClinicianSessionMarkdown: async () => { throw new Error('stub') },
      stopClinicianSession: async () => { throw new Error('stub') },
      retryLatestClinicianMessage: async () => { throw new Error('stub') },
      resolveClinicianApproval: async () => { throw new Error('stub') },
      submitUiBridgeResult: async () => ({}),
      listDevReflections: async () => ({ reflections: [], settings: {} } as never),
      updateDevReflectionSettings: async () => ({} as never),
      resetDevReflectionSettings: async () => ({} as never),
      isCodeExecutionEnabled: () => false,
      getExecutionPolicy: () => ({ codeExecutionEnabled: false, updatedAt: null }),
      updateExecutionPolicy: async (_actor, body) => ({
        codeExecutionEnabled: body.codeExecutionEnabled,
        updatedAt: new Date(0).toISOString(),
      }),
      resolveDevReflection: async () => ({} as never),
      forkClinicianSession: async () => { throw new Error('stub') },
      watchClinicianSession: async () => undefined,
      canAccessClinicianSession: async () => true,
      updateOpenArtifactConfig: async () => { throw new Error('stub') },
      resetOpenArtifactConfig: async () => { throw new Error('stub') },
      startOpenArtifactDaemon: async () => { throw new Error('stub') },
      stopOpenArtifactDaemon: async () => { throw new Error('stub') },
      restartOpenArtifactDaemon: async () => { throw new Error('stub') },
      dismissPendingOpenArtifactWake: async () => { throw new Error('stub') },
      attachHttpDispatcher: () => { attachedClientCount += 1 },
      close: async () => { closed += 1 },
    },
    attachOperationClient: () => { attachedClientCount += 1 },
    close: async () => {
      closed += 1
      void attachedClientCount
    },
  }
  return { port, closedCount: () => closed }
}

function createStubVoicePort(): VoicePort {
  return {
    getConfig: () => ({
      sttProvider: 'web-speech',
      ttsProvider: 'web-speech',
      sttAvailable: false,
      ttsAvailable: false,
      browserFallbackAllowed: true,
      ttsOptions: [],
      serverTokenConfigured: false,
      defaultVoice: 'young-female',
      sampleRate: 16000,
      voices: [],
    }),
    synthesize: async () => { throw new Error('stub') },
    openSttSession: () => { throw new Error('stub') },
  }
}

function createStubFhirInteropPort(): FhirInteropPort {
  const policy = createFhirExposurePolicy({
    capabilityScope: 'full-hospital',
    bootedModules: ['fhir-interop'],
  })
  return {
    repository: {} as FhirRepository,
    capabilityStatement: () => createCapabilityStatement({ includeResources: false }),
    exposedResourceTypes: policy.exposedResourceTypes,
    getExposurePolicy: () => policy,
    resolveContext: async () => ({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }),
  }
}

describe('M4b: L4 modules (agent-runtime, voice, fhir-interop), kernel cleanup & complete retirement of src/application/', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const runtime of runtimes.splice(0).reverse()) {
      await runtime.close()
    }
    for (const dir of tempDirs.splice(0).reverse()) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('completely retires apps/server/src/application/, shrinks app.ts <= 160 lines, keeps kernel acyclic/module-free, and enforces L4 module boundaries', () => {
    // 1. Flat apps/server/src/application/ directory is completely deleted (0 legacy files!)
    expect(existsSync(resolve(SERVER_SRC_DIR, 'application'))).toBe(false)

    // 2. Thin kernel app.ts <= 160 lines with zero L4 business route handlers or FHIR resource routes
    const appSource = readFileSync(resolve(SERVER_SRC_DIR, 'app.ts'), 'utf8')
    const appLines = appSource.trimEnd().split('\n')
    expect(appLines.length).toBeLessThanOrEqual(160)
    expect(appSource).not.toMatch(/\/api\/model-usage\//)
    expect(appSource).not.toMatch(/\/api\/agents\//)
    expect(appSource).not.toMatch(/\/api\/artifacts\//)
    expect(appSource).not.toMatch(/\/api\/open-artifact\//)
    expect(appSource).not.toMatch(/\/fhir\/R5\/:resourceType/)

    // 3. Genuine optional lazy loading: runtime.ts, app.ts, server.ts have ZERO static value imports of optional L4 modules
    for (const entry of ['runtime.ts', 'app.ts', 'server.ts']) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, entry), 'utf8')
      expect(source, `${entry} must not have static value import of modules/voice`).not.toMatch(
        /^\s*import\s+(?!type\b)[^;\n]*from\s+['"][^'"]*modules\/voice/m,
      )
      expect(source, `${entry} must not have static value import of modules/fhir-interop`).not.toMatch(
        /^\s*import\s+(?!type\b)[^;\n]*from\s+['"][^'"]*modules\/fhir-interop/m,
      )
      expect(source, `${entry} must not have static value import of modules/drg-cn`).not.toMatch(
        /^\s*import\s+(?!type\b)[^;\n]*from\s+['"][^'"]*modules\/drg-cn/m,
      )
    }

    // 3b. Self-assembly pilot (W1-3b): runtime.ts must not instantiate VoiceService or DrgCnService directly
    const runtimeSource = readFileSync(resolve(SERVER_SRC_DIR, 'runtime.ts'), 'utf8')
    expect(runtimeSource).not.toMatch(/\bnew\s+VoiceService\s*\(/)
    expect(runtimeSource).not.toMatch(/\bnew\s+DrgCnService\s*\(/)

    // 4. Kernel L0 contains moved primitives and ZERO imports from modules/** or retired application/**
    const kernelDir = resolve(SERVER_SRC_DIR, 'kernel')
    const kernelFiles = globSync('**/*.ts', { cwd: kernelDir }).map(f => f.replaceAll('\\', '/')).sort()
    expect(kernelFiles).toEqual(expect.arrayContaining([
      'audit-query.ts',
      'canonical-json.ts',
      'command-executor.ts',
      'outbox-dispatcher.ts',
      'patient-age.ts',
    ]))
    for (const rel of kernelFiles) {
      const source = readFileSync(resolve(kernelDir, rel), 'utf8')
      expect(source, `kernel/${rel} must never import modules/**`).not.toMatch(/from\s+['"][^'"]*modules\//)
      expect(source, `kernel/${rel} must never import retired application/**`).not.toMatch(/from\s+['"][^'"]*application\//)
    }

    // 5. agent-runtime strict SQL ownership (16 owned tables, SQL ONLY in infra/), pure domain/
    const agentRuntimeDir = resolve(SERVER_SRC_DIR, 'modules/agent-runtime')
    const agentRuntimeFiles = globSync('**/*.ts', { cwd: agentRuntimeDir }).map(f => f.replaceAll('\\', '/')).sort()
    expect(agentRuntimeFiles.some(f => f.startsWith('domain/'))).toBe(true)
    expect(agentRuntimeFiles.some(f => f.startsWith('infra/'))).toBe(true)
    expect(agentRuntimeFiles.some(f => f.startsWith('application/'))).toBe(true)
    expect(agentRuntimeFiles).toContain('http/routes.ts')
    expect(agentRuntimeFiles).toContain('module.ts')
    expect(agentRuntimeFiles).toContain('ports.ts')
    expect(agentRuntimeFiles).toContain('index.ts')

    const ownedAgentTables = getTablesByOwner('agent-runtime')
    expect(ownedAgentTables).toHaveLength(19)
    expect(ownedAgentTables).toContain('ambient_trigger_run')
    expect(ownedAgentTables).toContain('ambient_fact_turn_state')
    expect(ownedAgentTables).toContain('ambient_case_state')
    for (const rel of agentRuntimeFiles) {
      const source = readFileSync(resolve(agentRuntimeDir, rel), 'utf8')
      if (rel.startsWith('domain/')) {
        expect(source, `agent-runtime/${rel} domain must stay pure`).not.toMatch(
          /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process)/,
        )
        expect(source, `agent-runtime/${rel} domain must not read process.env`).not.toMatch(/\bprocess\.env\b/)
      }
      if (!rel.startsWith('infra/')) {
        expect(source, `SQL only allowed in infra/: agent-runtime/${rel}`).not.toMatch(/\.driver\.prepare\s*\(/)
      }
    }

    // 6. Optional voice & fhir-interop modules have zero direct SQL and pure domain/
    for (const modId of ['voice', 'fhir-interop'] as const) {
      const modDir = resolve(SERVER_SRC_DIR, 'modules', modId)
      const modFiles = globSync('**/*.ts', { cwd: modDir }).map(f => f.replaceAll('\\', '/')).sort()
      expect(modFiles).toEqual(expect.arrayContaining(['http/routes.ts', 'module.ts', 'ports.ts', 'index.ts']))
      for (const rel of modFiles) {
        const source = readFileSync(resolve(modDir, rel), 'utf8')
        expect(source, `modules/${modId}/${rel} must not execute direct SQL`).not.toMatch(/\.driver\.prepare\s*\(/)
        if (rel.startsWith('domain/')) {
          expect(source, `modules/${modId}/${rel} domain must stay pure`).not.toMatch(
            /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process)/,
          )
        }
      }
    }

    // 5b. agent-runtime model-task-recovery and model-usage-service must not bypass module boundaries via direct SQLite repos
    const modelTaskRecoverySource = readFileSync(
      resolve(agentRuntimeDir, 'application/model-task-recovery.ts'),
      'utf8',
    )
    expect(modelTaskRecoverySource).not.toContain('infrastructure/sqlite/')
    expect(modelTaskRecoverySource).not.toContain('LaboratoryServicePublicationRepository')
    expect(modelTaskRecoverySource).not.toContain('PatientPersonaRepository')
    const modelUsageServiceSource = readFileSync(
      resolve(agentRuntimeDir, 'application/model-usage-service.ts'),
      'utf8',
    )
    expect(modelUsageServiceSource).not.toContain('InpatientAdmissionRepository')
    expect(modelUsageServiceSource).not.toContain('OutpatientCaseRepository')

    // 7. CANONICAL_MODULE_CATALOG reflects implementedInModuleHost: true for agent-runtime, voice, fhir-interop
    //    and agent-runtime no longer depends on sandbox-only case-simulation
    expect(CANONICAL_MODULE_CATALOG.find(m => m.id === 'agent-runtime')).toMatchObject({
      id: 'agent-runtime',
      layer: 4,
      tier: 'domain',
      dependsOn: ['identity', 'hospital-catalog'],
      implementedInModuleHost: true,
    })
    expect(CANONICAL_MODULE_CATALOG.find(m => m.id === 'voice')).toMatchObject({
      id: 'voice',
      layer: 4,
      tier: 'optional',
      dependsOn: ['identity'],
      implementedInModuleHost: true,
    })
    expect(CANONICAL_MODULE_CATALOG.find(m => m.id === 'fhir-interop')).toMatchObject({
      id: 'fhir-interop',
      layer: 4,
      tier: 'optional',
      dependsOn: ['identity', 'hospital-catalog'],
      implementedInModuleHost: true,
    })
  })

  it('enforces ModuleHost dependency rules and lifecycle for agent-runtime, optional voice, and optional fhir-interop', async () => {
    const baseDeps: ModuleDefinition[] = [
      stubModule('identity', 1, 'core', [], IDENTITY_PORT, {} as IdentityPort),
      stubModule('hospital-catalog', 1, 'core', ['identity'], HOSPITAL_CATALOG_PORT, {} as HospitalCatalogPort),
      stubModule('outpatient', 2, 'domain', ['identity'], OUTPATIENT_PORT, {} as OutpatientPort),
      stubModule('inpatient', 2, 'domain', ['identity'], INPATIENT_PORT, {} as InpatientPort),
      stubModule('case-simulation', 3, 'domain', ['identity'], CASE_SIMULATION_PORT, {} as CaseSimulationPort),
    ]

    const stubAgent = createStubAgentRuntimePort()
    const agentModule = createAgentRuntimeModule({ agentRuntime: stubAgent.port })
    let voiceAttached = 0
    let voiceDetached = 0
    let attachedVoicePort: VoicePort | undefined
    let fhirAttached = 0
    let fhirDetached = 0
    const voiceSelfAssembledDef = createVoiceModule({
      config: { defaultVoice: 'sambert-zhixiao-v1' },
      onAttach: (port) => {
        voiceAttached += 1
        attachedVoicePort = port
      },
      onDetach: () => { voiceDetached += 1 },
    })

    // voice no longer depends on agent-runtime or consumes AGENT_RUNTIME_PORT
    expect(voiceSelfAssembledDef.requires).toEqual(['identity'])
    expect(voiceSelfAssembledDef.requires).not.toContain('agent-runtime')
    expect(voiceSelfAssembledDef.consumesPorts).toEqual([IDENTITY_PORT])
    expect(voiceSelfAssembledDef.consumesPorts).not.toContain(AGENT_RUNTIME_PORT)

    const optionalLoader = new OptionalModuleLoader([
      ['voice', async () => createVoiceModule({
        config: { defaultVoice: 'sambert-zhixiao-v1' },
        onAttach: (port) => {
          voiceAttached += 1
          attachedVoicePort = port
        },
        onDetach: () => { voiceDetached += 1 },
      })],
      ['fhir-interop', async () => createFhirInteropModule({
        fhir: createStubFhirInteropPort(),
        onAttach: () => { fhirAttached += 1 },
        onDetach: () => { fhirDetached += 1 },
      })],
    ])

    // agent-runtime narrowed requires: only identity + hospital-catalog (outpatient/inpatient/case-simulation are optional)
    expect(agentModule.requires).toEqual(['identity', 'hospital-catalog'])
    expect(agentModule.requires).not.toContain('case-simulation')
    expect(agentModule.consumesPorts).not.toContain(CASE_SIMULATION_PORT)

    // Missing hospital-catalog -> agent-runtime fails with MISSING_DEPENDENCY
    await expect(ModuleHost.boot({
      allowDomainSubset: true,
      modules: [...baseDeps.filter(m => m.id !== 'hospital-catalog' && m.id !== 'outpatient' && m.id !== 'inpatient'), agentModule],
      enabledModules: ['identity', 'agent-runtime'],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'MISSING_DEPENDENCY',
      moduleId: 'agent-runtime',
      missingDependencies: ['hospital-catalog'],
    } satisfies Partial<ModuleGraphError>)

    // Boots cleanly WITHOUT case-simulation, outpatient, OR inpatient (even in live worldMode!)
    const liveHost = await ModuleHost.boot({
      allowDomainSubset: true,
      modules: [...baseDeps.filter(m => m.id === 'identity' || m.id === 'hospital-catalog'), agentModule],
      worldMode: 'live',
      enabledModules: ['identity', 'hospital-catalog', 'agent-runtime'],
    })
    expect(liveHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'agent-runtime',
    ])
    await liveHost.shutdown()
    const closedAfterLiveBoot = stubAgent.closedCount()
    expect(closedAfterLiveBoot).toBe(1)

    // Missing identity -> optional voice fails with MISSING_DEPENDENCY
    await expect(ModuleHost.boot({
      modules: [],
      optionalLoader,
      enabledModules: ['voice'],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'MISSING_DEPENDENCY',
      moduleId: 'voice',
      missingDependencies: ['identity'],
    } satisfies Partial<ModuleGraphError>)

    // Voice self-assembles VoiceService inside register() and boots cleanly WITHOUT agent-runtime
    const voiceOnlyHost = await ModuleHost.boot({
      modules: [baseDeps[0]!],
      optionalLoader,
      enabledModules: ['identity', 'voice'],
    })
    expect(voiceOnlyHost.bootedModules).toEqual(['identity', 'voice'])
    const selfAssembledVoice = voiceOnlyHost.ports.resolve(VOICE_PORT)
    expect(selfAssembledVoice).toBe(attachedVoicePort)
    expect(selfAssembledVoice.limiter).toBeDefined()
    expect(selfAssembledVoice.attachSttWebSocket).toBeTypeOf('function')
    expect(selfAssembledVoice.getConfig()).toMatchObject({
      sttProvider: 'web-speech',
      ttsProvider: 'web-speech',
      sttAvailable: false,
      ttsAvailable: false,
      defaultVoice: null,
    })
    expect(voiceAttached).toBe(1)
    await voiceOnlyHost.shutdown()
    expect(voiceDetached).toBe(1)
    voiceAttached = 0
    voiceDetached = 0
    attachedVoicePort = undefined

    // Explicit stub VoicePort override still works with createVoiceModule({ voice }) and close() is idempotent
    let customVoiceDetached = 0
    const customVoiceDef = createVoiceModule({
      voice: createStubVoicePort(),
      onDetach: () => {
        customVoiceDetached += 1
      },
    })
    if (false as boolean) {
      // @ts-expect-error CreateVoiceModuleOptions forbids mixing injected voice with self-assembly config
      createVoiceModule({ voice: createStubVoicePort(), config: { defaultVoice: 'sambert-zhixiao-v1' } })
    }
    const customVoiceHost = await ModuleHost.boot({
      modules: [baseDeps[0]!, customVoiceDef],
      enabledModules: ['identity', 'voice'],
    })
    expect(customVoiceHost.ports.resolve(VOICE_PORT).getConfig().defaultVoice).toBe('young-female')
    await customVoiceHost.shutdown()
    expect(customVoiceDetached).toBe(1)

    // Calling returned ModuleInstance.close() repeatedly is strictly idempotent
    let directVoiceDetached = 0
    const directVoiceInstance = createVoiceModule({
      voice: createStubVoicePort(),
      onDetach: () => {
        directVoiceDetached += 1
      },
    }).register({
      moduleId: 'voice',
      worldMode: 'sandbox',
      kernel: { outbox: customVoiceHost.outbox },
      ports: {
        resolve: () => ({} as IdentityPort),
        tryResolve: () => undefined,
        register: () => undefined,
      } as never,
      outbox: customVoiceHost.outbox,
      mountRoutes: () => undefined,
      registerHealthCheck: () => undefined,
    })
    await Promise.resolve(directVoiceInstance).then((inst) => {
      inst?.close?.()
      inst?.close?.()
    })
    expect(directVoiceDetached).toBe(1)

    // Missing hospital-catalog -> optional fhir-interop fails with MISSING_DEPENDENCY
    await expect(ModuleHost.boot({
      modules: baseDeps.filter(m => m.id !== 'hospital-catalog'),
      optionalLoader,
      enabledModules: ['identity', 'fhir-interop'],
    })).rejects.toMatchObject({
      name: 'ModuleGraphError',
      code: 'MISSING_DEPENDENCY',
    } satisfies Partial<ModuleGraphError>)

    // All dependencies satisfied -> boots in deterministic topological order and cleanly detaches on shutdown
    const host = await ModuleHost.boot({
      modules: [...baseDeps, agentModule],
      optionalLoader,
      enabledModules: [
        'identity',
        'hospital-catalog',
        'outpatient',
        'inpatient',
        'case-simulation',
        'agent-runtime',
        'voice',
        'fhir-interop',
      ],
    })
    expect(host.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'inpatient',
      'outpatient',
      'case-simulation',
      'agent-runtime',
      'fhir-interop',
      'voice',
    ])
    expect(host.ports.has(AGENT_RUNTIME_PORT)).toBe(true)
    expect(host.ports.has(VOICE_PORT)).toBe(true)
    expect(host.ports.has(FHIR_INTEROP_PORT)).toBe(true)
    expect(voiceAttached).toBe(1)
    expect(fhirAttached).toBe(1)

    const health = await host.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.checks['agent-runtime']?.ok).toBe(true)
    expect(health.checks.voice?.ok).toBe(true)
    expect(health.checks['fhir-interop']?.ok).toBe(true)

    await host.shutdown()
    expect(stubAgent.closedCount()).toBe(closedAfterLiveBoot + 1)
    expect(voiceDetached).toBe(1)
    expect(fhirDetached).toBe(1)
  })

  it('supports optional voice disabled: not in bootedModules, Bailian client not initialized, /api/voice/* returns 503 MODULE_DISABLED', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-m4b-voice-off-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const connectUpstreamSpy = vi.fn(() => {
      throw new Error('Bailian upstream MUST NEVER be initialized when voice module is disabled')
    })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'hospital.sqlite'),
      demoPassword: password,
      enabledModules: [...NON_OPTIONAL_MODULE_IDS, 'drg-cn', 'fhir-interop'],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      voice: {
        bailianToken: 'synthetic-must-never-be-initialized',
        defaultVoice: 'sambert-zhixiao-v1',
      },
      voiceConnectUpstream: connectUpstreamSpy,
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.bootedModules).not.toContain('voice')
    expect(runtime.moduleHost.bootedModules).toContain('agent-runtime')
    expect(runtime.moduleHost.bootedModules).toContain('fhir-interop')
    expect(runtime.moduleHost.ports.has(VOICE_PORT)).toBe(false)
    expect(runtime.voice).toBeUndefined()
    expect(connectUpstreamSpy).not.toHaveBeenCalled()

    const configResp = await runtime.app.request('/api/voice/config')
    expect(configResp.status).toBe(503)
    expect(await configResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })

    const ttsResp = await runtime.app.request('/api/voice/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ text: '测试语音' }),
    })
    expect(ttsResp.status).toBe(503)
    expect(await ttsResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
  })

  it('supports optional fhir-interop disabled: not in bootedModules and /fhir/R5/* returns 503 MODULE_DISABLED', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-m4b-fhir-off-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'hospital.sqlite'),
      demoPassword: password,
      enabledModules: [...NON_OPTIONAL_MODULE_IDS, 'drg-cn', 'voice'],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.bootedModules).not.toContain('fhir-interop')
    expect(runtime.moduleHost.bootedModules).toContain('agent-runtime')
    expect(runtime.moduleHost.bootedModules).toContain('voice')
    expect(runtime.moduleHost.ports.has(FHIR_INTEROP_PORT)).toBe(false)
    expect(runtime.fhirInterop).toBeUndefined()

    const metadataResp = await runtime.app.request('/fhir/R5/metadata')
    expect(metadataResp.status).toBe(503)
    expect(await metadataResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })

    const patientResp = await runtime.app.request('/fhir/R5/Patient')
    expect(patientResp.status).toBe(503)
    expect(await patientResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
  })

  it('runs agent-runtime HTTP routes, OperationClient, read-only ClinicalReadPort, enabled voice, and read-only fhir-interop end-to-end', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-m4b-e2e-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'hospital.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.bootedModules).toEqual(expect.arrayContaining([
      'agent-runtime',
      'voice',
      'fhir-interop',
    ]))
    expect(runtime.moduleHost.ports.has(AGENT_RUNTIME_PORT)).toBe(true)
    expect(runtime.moduleHost.ports.has(VOICE_PORT)).toBe(true)
    expect(runtime.moduleHost.ports.has(FHIR_INTEROP_PORT)).toBe(true)

    const login = async (name: string) => {
      const resp = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: `${name}@demo.clinmesh.local`, password }),
      })
      expect(resp.status).toBe(200)
      return resp.headers.get('set-cookie')!.split(';', 1)[0]!
    }

    const adminCookie = await login('admin')
    const doctorCookie = await login('doctor')

    // 1. Model-usage HTTP routes & CSRF guard before JSON parsing
    for (const path of [
      '/api/model-usage/overview',
      '/api/model-usage/control',
      '/api/model-usage/pricing',
      '/api/model-usage/retention',
    ]) {
      const resp = await runtime.app.request(path, { headers: { cookie: adminCookie } })
      expect(resp.status, path).toBe(200)
    }

    const csrfRejected = await runtime.app.request('/api/model-usage/control', {
      method: 'PUT',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: 'not-valid-json{',
    })
    expect(csrfRejected.status).toBe(403)
    expect(await csrfRejected.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

    // 2. Agent session, artifacts, and open-artifact HTTP routes
    const createSessionResp = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin: 'http://localhost',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'M4b 模块化测试会话' }),
    })
    expect(createSessionResp.status).toBe(201)
    const createdSession = await createSessionResp.json() as { session: { sessionId: string } }
    expect(createdSession.session.sessionId).toBeTruthy()

    const listSessionsResp = await runtime.app.request('/api/agents/sessions', {
      headers: { cookie: doctorCookie },
    })
    expect(listSessionsResp.status).toBe(200)

    const artifactsResp = await runtime.app.request('/api/artifacts', {
      headers: { cookie: doctorCookie },
    })
    expect(artifactsResp.status).toBe(200)
    expect(await artifactsResp.json()).toMatchObject({ items: [], total: 0 })

    // collaboration-canvas is an optional plugin default-OFF in sandbox × full-hospital
    const openArtifactResp = await runtime.app.request('/api/open-artifact/status', {
      headers: { cookie: doctorCookie },
    })
    expect(openArtifactResp.status).toBe(503)
    expect(await openArtifactResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })

    // 3. Explicit OperationClient routes through in-process Hono app
    const opClient = createOperationClient(req => Promise.resolve(runtime.app.fetch(req)))
    const healthViaClient = await opClient.dispatch(new Request('http://localhost/api/health'))
    expect(healthViaClient.status).toBe(200)

    // 4. Read-only ClinicalReadPort (createVisibleCaseReader) reads clinician-visible case detail safely
    const workspaces = new WorkspaceRepository(runtime.database)
    const visibleReader = createVisibleCaseReader((_actor, caseId) => ({
      caseId,
      status: 'first-visit',
      patient: { id: 'pat-1', name: '合成测试患者', gender: 'male', birthDate: '1970-05-01', versionId: '1' },
      encounter: { id: 'enc-1', status: 'in-progress', versionId: '1' },
      triage: {
        chiefComplaint: '胸闷 2 天',
        bloodPressure: { systolicMmHg: 132, diastolicMmHg: 82 },
        pulseBpm: 76,
        temperatureC: 36.6,
        respirationBpm: 18,
        oxygenSaturationPct: 98,
      },
      priorFacts: [{ display: '原发性高血压' }],
      allergies: [],
      consultation: { turns: [] },
      laboratoryRequests: { requests: [] },
      examinationRequests: { requests: [] },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
    }) as never, (workspaceId, epoch) => workspaces.getActiveScenarioRunId(workspaceId, epoch))
    const summary = visibleReader.readVisibleCaseSummary({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      roleCode: 'outpatient-doctor',
      encounterId: 'enc-1',
      caseId: 'case-1',
    })
    expect(summary).toContain('合成测试患者')
    expect(summary).toContain('胸闷 2 天')
    expect(summary).toContain('原发性高血压')
    expect(visibleReader.readVisiblePatientName?.({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      roleCode: 'outpatient-doctor',
      encounterId: 'enc-1',
      caseId: 'case-1',
    })).toBe('合成测试患者')

    // 5. Optional voice enabled: /api/voice/config returns 200
    const voiceConfigResp = await runtime.app.request('/api/voice/config', {
      headers: { cookie: doctorCookie },
    })
    expect(voiceConfigResp.status).toBe(200)

    // 6. Optional fhir-interop enabled: read-only R5 5.0.0 works and PUT is rejected with 405
    const metadataResp = await runtime.app.request('/fhir/R5/metadata', {
      headers: { cookie: doctorCookie },
    })
    expect(metadataResp.status).toBe(200)
    expect(capabilityStatementSchema.parse(await metadataResp.json())).toMatchObject({
      resourceType: 'CapabilityStatement',
      fhirVersion: '5.0.0',
    })

    const patientSearchResp = await runtime.app.request('/fhir/R5/Patient', {
      headers: { cookie: doctorCookie },
    })
    expect(patientSearchResp.status).toBe(200)
    expect(fhirBundleSchema.parse(await patientSearchResp.json()).type).toBe('searchset')

    const putRejected = await runtime.app.request('/fhir/R5/Patient/synthetic-1', {
      method: 'PUT',
      headers: {
        cookie: doctorCookie,
        origin: 'http://localhost',
        'content-type': 'application/fhir+json',
      },
      body: JSON.stringify({ resourceType: 'Patient', id: 'synthetic-1' }),
    })
    expect(putRejected.status).toBe(405)
    expect(operationOutcomeSchema.parse(await putRejected.json()).issue[0]?.code).toBe('not-supported')

    // 7. Model usage reconcile/reprice authenticate BEFORE param/JSON parsing (invalid UUID + malformed JSON -> 401)
    for (const operation of ['reconcile', 'reprice'] as const) {
      const unauthRes = await runtime.app.request(`/api/model-usage/requests/not-a-uuid/${operation}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer invalid',
          'content-type': 'application/json',
          origin: 'http://localhost',
          'idempotency-key': `unauth-model-usage-${randomUUID()}`,
        },
        body: '{malformed-json',
      })
      expect(unauthRes.status, `/api/model-usage/requests/not-a-uuid/${operation} should return 401`).toBe(401)
    }
  })
})
