import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activeHisOperationsResponseSchema } from '@clinmesh/contracts/his-operations'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CLINMESH_MODULE_CATALOG,
  InTransactionHookError,
  InTransactionHookRegistry,
  ModuleHost,
  applyMigrations,
  createDefaultRuntimeAssemblyProfile,
  openClinMeshDatabase,
  type ClinMeshModuleId,
  type ModuleDefinition,
} from '../src/kernel/index.ts'
import { AGENT_RUNTIME_PORT } from '../src/modules/agent-runtime/ports.ts'
import { CANONICAL_MODULE_CATALOG } from '../src/modules/data-governance/index.ts'
import { DIAGNOSTICS_REPORT_VIEWED_HOOK } from '../src/modules/diagnostics/ports.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))
const ORIGIN = 'http://localhost'
const TEST_AUTH_SECRET = 'disabled-publisher-hook-auth-secret-32-chars'
const TEST_CURSOR_SECRET = 'disabled-publisher-hook-cursor-secret-32-chars'
const TEST_PASSWORD = 'Disabled-Publisher-Test-2026!'

const CORE_MODULE_IDS: readonly ClinMeshModuleId[] = CLINMESH_MODULE_CATALOG
  .filter(entry => entry.tier === 'core')
  .map(entry => entry.id)

const DEPENDS_ON_BY_MODULE = new Map<ClinMeshModuleId, readonly ClinMeshModuleId[]>(
  CANONICAL_MODULE_CATALOG.map(entry => [entry.id, entry.dependsOn]),
)

function computeMinimalSliceForModule(moduleId: ClinMeshModuleId): ClinMeshModuleId[] {
  const included = new Set<ClinMeshModuleId>(CORE_MODULE_IDS)
  const visit = (id: ClinMeshModuleId) => {
    if (included.has(id)) return
    included.add(id)
    for (const dep of DEPENDS_ON_BY_MODULE.get(id) ?? []) {
      visit(dep)
    }
  }
  visit(moduleId)
  return CLINMESH_MODULE_CATALOG
    .map(entry => entry.id)
    .filter(id => included.has(id))
}

function discoverModulesDeclaringSubscribesHooks(): ClinMeshModuleId[] {
  const modulesDir = resolve(SERVER_SRC_DIR, 'modules')
  const discovered: ClinMeshModuleId[] = []
  for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const moduleFile = join(modulesDir, entry.name, 'module.ts')
    let source = ''
    try {
      source = readFileSync(moduleFile, 'utf8')
    } catch {
      continue
    }
    if (/\bsubscribesHooks\s*:/.test(source)) {
      discovered.push(entry.name as ClinMeshModuleId)
    }
  }
  return discovered.toSorted()
}

async function signInAsDemoAdmin(
  app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> },
): Promise<string> {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({
      email: 'admin@demo.clinmesh.local',
      password: TEST_PASSWORD,
    }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
  expect(cookie).toBeTruthy()
  return cookie!
}

describe('In-transaction hook disabled-publisher assembly matrix', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function createTempDbPath(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    return join(dir, 'clinmesh.sqlite')
  }

  function baseRuntimeOptions(databasePath: string) {
    return {
      authBaseUrl: ORIGIN,
      authSecret: TEST_AUTH_SECRET,
      cursorSecret: TEST_CURSOR_SECRET,
      databasePath,
      databaseSynchronous: 'OFF' as const,
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply' as const,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    }
  }

  it('boots every hook-subscribing module in a minimal valid slice with each optional publisher disabled (register -> link -> start -> close)', async () => {
    // 1. Discover every real (subscriber, publisher) hook subscription from a live full-hospital boot
    //    and verify all modules declaring subscribesHooks in source are represented.
    const fullDbPath = await createTempDbPath('clinmesh-hook-discover-')
    const fullRuntime = await createClinMeshRuntime(baseRuntimeOptions(fullDbPath))
    let registrations: ReturnType<typeof fullRuntime.inTransactionHooks.listRegistrations>
    try {
      registrations = fullRuntime.inTransactionHooks.listRegistrations()
    } finally {
      await fullRuntime.close()
    }

    const declaredSubscribersInSource = discoverModulesDeclaringSubscribesHooks()
    expect(declaredSubscribersInSource.length).toBeGreaterThanOrEqual(5)

    const discoveredSubscribers = [...new Set(registrations.map(entry => entry.subscriberModuleId))].toSorted()
    expect(discoveredSubscribers).toEqual(declaredSubscribersInSource)

    const uniquePairs = new Map<string, { subscriberModuleId: ClinMeshModuleId; publisherModuleId: ClinMeshModuleId }>()
    for (const registration of registrations) {
      const key = `${registration.subscriberModuleId}->${registration.publisherModuleId}`
      uniquePairs.set(key, {
        subscriberModuleId: registration.subscriberModuleId,
        publisherModuleId: registration.publisherModuleId,
      })
    }

    const testedPairs: string[] = []
    for (const [pairKey, { subscriberModuleId, publisherModuleId }] of [...uniquePairs.entries()].toSorted()) {
      const minimalSlice = computeMinimalSliceForModule(subscriberModuleId)
      // Skip only if the publisher is a required hard dependency (or core module) of the subscriber.
      if (minimalSlice.includes(publisherModuleId)) {
        continue
      }
      testedPairs.push(pairKey)

      const sliceDbPath = await createTempDbPath(`clinmesh-hook-slice-${subscriberModuleId}-`)
      const sliceRuntime = await createClinMeshRuntime({
        ...baseRuntimeOptions(sliceDbPath),
        assembly: {
          worldMode: 'sandbox',
          capabilityScope: 'specialist-lite',
          enabledModules: minimalSlice,
        },
      })

      try {
        expect(sliceRuntime.moduleHost.bootedModules).toContain(subscriberModuleId)
        expect(sliceRuntime.moduleHost.bootedModules).not.toContain(publisherModuleId)

        const health = await sliceRuntime.moduleHost.healthCheck()
        expect(health.ok, `health check failed for slice ${pairKey}`).toBe(true)

        const activeRegistrations = sliceRuntime.inTransactionHooks.listRegistrations()
        expect(
          activeRegistrations.some(
            entry => entry.subscriberModuleId === subscriberModuleId && entry.publisherModuleId === publisherModuleId,
          ),
          `disabled publisher "${publisherModuleId}" must not be registered by "${subscriberModuleId}"`,
        ).toBe(false)

        const cookie = await signInAsDemoAdmin(sliceRuntime.app)
        const opsResponse = await sliceRuntime.app.request('/api/his/v1/operations', {
          headers: { cookie },
        })
        expect(opsResponse.status, `operations failed for slice ${pairKey}`).toBe(200)
        const opsBody = activeHisOperationsResponseSchema.parse(await opsResponse.json())
        expect(opsBody.operations.length).toBeGreaterThan(0)
        expect(opsBody.bootedModules).toContain(subscriberModuleId)
        expect(opsBody.bootedModules).not.toContain(publisherModuleId)

        // When outpatient is disabled alongside agent-runtime, ambientTrigger must degrade safely
        // instead of treating a disabled optional port proxy as a live service.
        if (subscriberModuleId === 'agent-runtime') {
          expect(sliceRuntime.moduleHost.bootedModules).not.toContain('outpatient')
          const agentRuntime = sliceRuntime.moduleHost.ports.resolve(AGENT_RUNTIME_PORT)
          const syntheticActor = {
            actorId: 'actor-synthetic-admin',
            epoch: 'epoch-1',
            organizationId: 'org-clinmesh',
            practitionerId: 'practitioner-synthetic',
            practitionerRoleId: 'role-synthetic',
            roleCode: 'outpatient-doctor' as const,
            scenarioRunId: 'run-synthetic',
            workspaceId: 'workspace-demo',
          }
          const ambientTrigger = agentRuntime.ambientTrigger
          expect(ambientTrigger).toBeDefined()
          if (ambientTrigger === undefined) {
            throw new Error('Expected ambientTrigger to be defined on agentRuntime')
          }
          expect(ambientTrigger.setPaused(syntheticActor, 'case-nonexistent', true)).toEqual({
            caseId: 'case-nonexistent',
            paused: true,
          })
          const retryResult = ambientTrigger.retry(syntheticActor, 'case-nonexistent')
          expect(retryResult.caseId).toBe('case-nonexistent')
          await ambientTrigger.waitForIdle(syntheticActor, 'case-nonexistent')
        }
      } finally {
        await sliceRuntime.close()
      }
    }

    // Confirm every expected optional publisher slice was actually exercised.
    expect(testedPairs).toEqual(expect.arrayContaining([
      'agent-runtime->diagnostics',
      'clinical-proposal->clinical-evidence',
      'clinical-proposal->diagnostics',
      'longitudinal-care->diagnostics',
      'outpatient->billing',
      'outpatient->diagnostics',
      'pharmacy->billing',
    ]))
  }, 60_000)

  it('negative control: fails boot with HOOK_NOT_DECLARED_FOR_PUBLISH when a subscriber registers a hook whose publisher is disabled', async () => {
    const dbPath = await createTempDbPath('clinmesh-hook-negative-')
    const database = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => {
      database.close()
    })
    applyMigrations(database)
    const inTransactionHooks = new InTransactionHookRegistry({ database })

    const makeNoopCore = (id: 'identity' | 'hospital-catalog' | 'data-governance'): ModuleDefinition => ({
      id,
      layer: 1,
      tier: 'core',
      worlds: ['sandbox', 'live'],
      requires: [],
      register: () => ({}),
    })

    const unguardedSubscriber: ModuleDefinition = {
      id: 'agent-runtime',
      layer: 4,
      tier: 'domain',
      worlds: ['sandbox', 'live'],
      requires: ['identity', 'hospital-catalog'],
      subscribesHooks: [DIAGNOSTICS_REPORT_VIEWED_HOOK],
      register: () => ({
        link(linkContext) {
          // Intentionally omits `linkContext.isModuleEnabled('diagnostics')` to prove
          // ModuleHost + InTransactionHookRegistry reject unguarded registration.
          linkContext.kernel.inTransactionHooks!.register(DIAGNOSTICS_REPORT_VIEWED_HOOK, {
            subscriberModuleId: 'agent-runtime',
            handler: () => undefined,
          })
        },
      }),
    }

    let caught: unknown
    try {
      await ModuleHost.boot({
        modules: [
          makeNoopCore('identity'),
          makeNoopCore('hospital-catalog'),
          makeNoopCore('data-governance'),
          unguardedSubscriber,
        ],
        profile: createDefaultRuntimeAssemblyProfile({
          worldMode: 'sandbox',
          capabilityScope: 'specialist-lite',
          enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'agent-runtime'],
        }),
        inTransactionHooks,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(InTransactionHookError)
    expect((caught as InTransactionHookError).code).toBe('HOOK_NOT_DECLARED_FOR_PUBLISH')
  })
})
