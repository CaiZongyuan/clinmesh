import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runtimeAssemblyProfileSchema } from '../src/kernel/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import {
  SUPERVISED_RESTART_EXIT_CODE,
  createSupervisedRestartController,
  startServer,
} from '../src/server.ts'

describe('M6a supervised restart controller & enriched assembly profile metadata', () => {
  const directories: string[] = []

  afterEach(async () => {
    while (directories.length > 0) {
      await rm(directories.pop()!, { recursive: true, force: true })
    }
  })

  it.each([false, true])('flushes HTTP 200 supervised restart response, stops HTTP listener, closes runtime cleanly, and exits with code 75 (active stream: %s)', async activeStream => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m6a-supervised-'))
    directories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const events: string[] = []
    let exitCode: number | undefined
    let resolveExit!: () => void
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve
    })

    const controller = createSupervisedRestartController({
      flushDelayMs: 25,
      drainTimeoutMs: 500,
      logger: { info: () => undefined, error: () => undefined },
      exit: (code) => {
        exitCode = code
        events.push(`exit:${code}`)
        resolveExit()
      },
    })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://127.0.0.1',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://127.0.0.1'],
      dataGovernance: {
        onSupervisedRestart: () => {
          events.push('scheduled')
          controller.schedule()
        },
      },
    })

    const originalClose = runtime.close.bind(runtime)
    const trackedRuntime = {
      async close() {
        events.push('runtime-close-start')
        await originalClose()
        events.push('runtime-close-done')
      },
    }

    const server = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      identity: runtime.identity,
      port: 0,
      voice: runtime.voice,
    })
    controller.bind({ server, runtime: trackedRuntime })

    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('Expected numeric server address')
    }
    const baseUrl = `http://127.0.0.1:${address.port}`

    const signInResp = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password }),
    })
    expect(signInResp.status).toBe(200)
    const cookie = signInResp.headers.get('set-cookie')?.split(';', 1)[0] ?? ''

    // Enriched GET /api/assembly/v1/profile exposes topological metadata & supervisedRestartAvailable
    const profileResp = await fetch(`${baseUrl}/api/assembly/v1/profile`, {
      headers: { cookie },
    })
    expect(profileResp.status).toBe(200)
    const profile = await profileResp.json() as {
      supervisedRestartAvailable: boolean
      restartRequired: boolean
      safeMode: boolean
      failedModules: string[]
      lastKnownGoodModules: string[]
      modules: Array<{
        id: string
        requiredBy: string[]
        booted: boolean
        enabled: boolean
        pendingRestart: boolean
      }>
    }
    expect(profile.supervisedRestartAvailable).toBe(true)
    expect(profile.restartRequired).toBe(false)
    expect(profile.safeMode).toBe(false)
    expect(profile.failedModules).toEqual([])
    expect(profile.lastKnownGoodModules.length).toBeGreaterThan(0)
    const billingModule = profile.modules.find(mod => mod.id === 'billing')
    expect(billingModule).toMatchObject({
      id: 'billing',
      booted: true,
      enabled: true,
      pendingRestart: false,
    })
    expect(billingModule?.requiredBy).toEqual(expect.arrayContaining(['drg-cn', 'inpatient']))

    const stream = activeStream ? await fetch(`${baseUrl}/api/his/v1/workspace/events`, {
      headers: { cookie, 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' },
    }) : undefined
    const reader = stream?.body?.getReader()
    if (activeStream) {
      expect(stream?.status).toBe(200)
      expect(new TextDecoder().decode((await reader?.read())?.value)).toContain('"type":"ready"')
    }

    // Trigger supervised restart over real HTTP and confirm response completes BEFORE exit(75)
    const restartResp = await fetch(`${baseUrl}/api/assembly/v1/restart`, {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://127.0.0.1',
        'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
      },
    })
    expect(restartResp.status).toBe(200)
    expect(await restartResp.json()).toEqual({
      accepted: true,
      mode: 'supervised',
    })
    events.push('http-response-received')

    await exited

    if (activeStream) expect((await reader?.read())?.done).toBe(true)
    expect(server.listening).toBe(false)
    expect(exitCode).toBe(SUPERVISED_RESTART_EXIT_CODE)
    expect(controller.isRestarting()).toBe(true)
    expect(events).toEqual([
      'scheduled',
      'http-response-received',
      'runtime-close-start',
      'runtime-close-done',
      'exit:75',
    ])
  })

  it('runs real 3-boot createClinMeshRuntime Safe-Mode Rollback preserving all lastKnownGood domain modules, persisting rollback diagnostics, and clearing them on next clean boot', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m6a-safemode-'))
    directories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const databasePath = join(directory, 'clinmesh.sqlite')
    const assemblyPath = join(directory, 'runtime-assembly.json')

    const baseOptions = {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: password,
      migrationMode: 'apply' as const,
      trustedOrigins: ['http://localhost'],
    }

    const signInAdmin = async (runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>): Promise<string> => {
      const resp = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password }),
      })
      expect(resp.status).toBe(200)
      return resp.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    }

    const expectedDomainModules = [
      'billing',
      'cds',
      'diagnostics',
      'pharmacy',
      'outpatient',
      'inpatient',
      'case-simulation',
      'agent-runtime',
    ]

    // ── Boot 1: Clean startup persists lastKnownGood to runtime-assembly.json ──
    const runtime1 = await createClinMeshRuntime({
      ...baseOptions,
      now: () => new Date('2026-12-02T03:00:00.000Z'),
    })
    let boot1ActiveModules: string[] = []
    try {
      expect(runtime1.moduleHost.safeMode).toBe(false)
      expect(runtime1.moduleHost.lastBootRollback).toBeUndefined()

      const persistedBoot1 = runtimeAssemblyProfileSchema.parse(
        JSON.parse(await readFile(assemblyPath, 'utf8')) as unknown,
      )
      expect(persistedBoot1.lastBootRollback).toBeUndefined()
      expect(persistedBoot1.lastKnownGood?.verifiedAt).toBe('2026-12-02T03:00:00.000Z')
      expect(persistedBoot1.lastKnownGood?.enabledModules).toEqual(expect.arrayContaining([
        'identity',
        'hospital-catalog',
        'data-governance',
        ...expectedDomainModules,
        'drg-cn',
        'voice',
        'fhir-interop',
      ]))

      const adminCookie1 = await signInAdmin(runtime1)
      const profile1Resp = await runtime1.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie1 },
      })
      expect(profile1Resp.status).toBe(200)
      const profile1 = await profile1Resp.json() as {
        activeModules: string[]
        bootedModuleHostModules: string[]
        safeMode: boolean
        safeModeReason?: string
        failedModules: string[]
        lastKnownGoodModules: string[]
        pendingRestart: boolean
      }
      boot1ActiveModules = profile1.activeModules
      expect(profile1.safeMode).toBe(false)
      expect(profile1.safeModeReason).toBeUndefined()
      expect(profile1.failedModules).toEqual([])
      expect(profile1.pendingRestart).toBe(false)
      expect(profile1.lastKnownGoodModules).toEqual(expect.arrayContaining(expectedDomainModules))

      // Request enabling optional module `lakehouse` for Boot 2
      const putResp = await runtime1.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie1,
          origin: 'http://localhost',
          'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
        },
        body: JSON.stringify({
          enabledModules: [...boot1ActiveModules, 'lakehouse'],
        }),
      })
      expect(putResp.status).toBe(200)
      expect(await putResp.json()).toMatchObject({ requiresRestart: true })
    } finally {
      await runtime1.close()
    }

    // ── Boot 2: Optional `lakehouse` fails during boot -> rolls back preserving ALL lastKnownGood domain modules ──
    const runtime2 = await createClinMeshRuntime({
      ...baseOptions,
      now: () => new Date('2026-12-02T03:05:00.000Z'),
      optionalModuleLoaders: {
        lakehouse: async () => ({
          id: 'lakehouse',
          layer: 4,
          tier: 'optional',
          worlds: ['sandbox', 'live'],
          requires: ['data-governance'],
          register() {
            throw new Error('DuckDB native binding missing on host')
          },
        }),
      },
    })
    try {
      expect(runtime2.moduleHost.safeMode).toBe(true)
      expect(runtime2.moduleHost.lastBootRollback?.failedModuleId).toBe('lakehouse')
      expect(runtime2.moduleHost.bootedModules).not.toContain('lakehouse')
      // All lastKnownGood domain + healthy optional modules MUST remain booted (NOT dropped to 3 core modules!)
      expect(runtime2.moduleHost.bootedModules).toEqual(expect.arrayContaining([
        'identity',
        'hospital-catalog',
        'data-governance',
        ...expectedDomainModules,
        'drg-cn',
        'voice',
        'fhir-interop',
      ]))
      expect(runtime2.lakehouse).toBeUndefined()
      expect(runtime2.drgCn).toBeDefined()

      // Verify rollback diagnostics persisted to runtime-assembly.json
      const persistedBoot2 = runtimeAssemblyProfileSchema.parse(
        JSON.parse(await readFile(assemblyPath, 'utf8')) as unknown,
      )
      expect(persistedBoot2.enabledModules).not.toContain('lakehouse')
      expect(persistedBoot2.enabledModules).toEqual(expect.arrayContaining(expectedDomainModules))
      expect(persistedBoot2.lastBootRollback).toMatchObject({
        failedModuleId: 'lakehouse',
        reason: 'DuckDB native binding missing on host',
        rolledBackAt: '2026-12-02T03:05:00.000Z',
      })
      expect(persistedBoot2.lastKnownGood?.verifiedAt).toBe('2026-12-02T03:00:00.000Z')

      // Verify GET /api/assembly/v1/profile reports synced active boot state & Safe-Mode diagnostics
      const adminCookie2 = await signInAdmin(runtime2)
      const profile2Resp = await runtime2.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie2 },
      })
      expect(profile2Resp.status).toBe(200)
      const profile2 = await profile2Resp.json() as {
        activeModules: string[]
        bootedModuleHostModules: string[]
        safeMode: boolean
        safeModeReason?: string
        failedModules: string[]
        lastKnownGoodModules: string[]
        lastBootRollback?: { failedModuleId: string; reason: string }
        pendingRestart: boolean
        supervisedRestartAvailable: boolean
        modules: Array<{ id: string; booted: boolean; enabled: boolean }>
      }
      expect(profile2.safeMode).toBe(true)
      expect(profile2.safeModeReason).toBe('DuckDB native binding missing on host')
      expect(profile2.failedModules).toEqual(['lakehouse'])
      expect(profile2.lastBootRollback?.failedModuleId).toBe('lakehouse')
      expect(profile2.activeModules).not.toContain('lakehouse')
      expect(profile2.activeModules).toEqual(expect.arrayContaining(expectedDomainModules))
      expect(profile2.bootedModuleHostModules).toEqual(profile2.activeModules)
      expect(profile2.lastKnownGoodModules).toEqual(expect.arrayContaining(expectedDomainModules))
      expect(profile2.pendingRestart).toBe(false)
      expect(profile2.supervisedRestartAvailable).toBe(false)
      expect(profile2.modules.find(mod => mod.id === 'lakehouse')).toMatchObject({
        id: 'lakehouse',
        booted: false,
        enabled: false,
      })
    } finally {
      await runtime2.close()
    }

    // ── Boot 3: Clean startup clears lastBootRollback, sets safeMode: false, and updates lastKnownGood ──
    const runtime3 = await createClinMeshRuntime({
      ...baseOptions,
      now: () => new Date('2026-12-02T03:10:00.000Z'),
    })
    try {
      expect(runtime3.moduleHost.safeMode).toBe(false)
      expect(runtime3.moduleHost.lastBootRollback).toBeUndefined()
      expect(runtime3.moduleHost.bootedModules).toEqual(expect.arrayContaining(expectedDomainModules))

      const persistedBoot3 = runtimeAssemblyProfileSchema.parse(
        JSON.parse(await readFile(assemblyPath, 'utf8')) as unknown,
      )
      expect(persistedBoot3.lastBootRollback).toBeUndefined()
      expect(persistedBoot3.lastKnownGood?.verifiedAt).toBe('2026-12-02T03:10:00.000Z')
      expect(persistedBoot3.lastKnownGood?.enabledModules).toEqual(expect.arrayContaining(expectedDomainModules))

      const adminCookie3 = await signInAdmin(runtime3)
      const profile3Resp = await runtime3.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie3 },
      })
      expect(profile3Resp.status).toBe(200)
      const profile3 = await profile3Resp.json() as {
        safeMode: boolean
        safeModeReason?: string
        failedModules: string[]
        lastBootRollback?: unknown
        lastKnownGood?: { verifiedAt: string; enabledModules: string[] }
        lastKnownGoodModules: string[]
        pendingRestart: boolean
      }
      expect(profile3.safeMode).toBe(false)
      expect(profile3.safeModeReason).toBeUndefined()
      expect(profile3.failedModules).toEqual([])
      expect(profile3.lastBootRollback).toBeUndefined()
      expect(profile3.lastKnownGood?.verifiedAt).toBe('2026-12-02T03:10:00.000Z')
      expect(profile3.lastKnownGoodModules).toEqual(expect.arrayContaining(expectedDomainModules))
      expect(profile3.pendingRestart).toBe(false)
    } finally {
      await runtime3.close()
    }
  })

  it('enforces the single truthful module toggle contract: rejects disabling required domain modules while preserving dependentChains and honoring optional module toggles', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m6a-toggle-contract-'))
    directories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const databasePath = join(directory, 'clinmesh.sqlite')

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })

    try {
      const signInResp = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password }),
      })
      expect(signInResp.status).toBe(200)
      const cookie = signInResp.headers.get('set-cookie')?.split(';', 1)[0] ?? ''

      const profileResp = await runtime.app.request('/api/assembly/v1/profile', {
        headers: { cookie },
      })
      expect(profileResp.status).toBe(200)
      const profile = await profileResp.json() as { activeModules: string[] }

      // 1. Disabling `billing` while dependents remain enabled returns 409 MODULE_TOGGLE_OFF_BLOCKED with dependentChains
      const billingBlocked = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' },
        body: JSON.stringify({
          enabledModules: profile.activeModules.filter(id => id !== 'billing'),
        }),
      })
      expect(billingBlocked.status).toBe(409)
      expect(await billingBlocked.json()).toMatchObject({
        error: {
          code: 'MODULE_TOGGLE_OFF_BLOCKED',
          details: { targetId: 'billing', reason: 'depended-upon' },
        },
      })

      // 2. Disabling leaf domain module `agent-runtime` (even alongside its optional dependent `voice`) is rejected with 400 RUNTIME_MODULE_REQUIRED
      const domainBlocked = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' },
        body: JSON.stringify({
          enabledModules: profile.activeModules.filter(id => id !== 'voice' && id !== 'agent-runtime'),
        }),
      })
      expect(domainBlocked.status).toBe(400)
      expect(await domainBlocked.json()).toMatchObject({
        error: {
          code: 'RUNTIME_MODULE_REQUIRED',
          details: {
            targetId: 'agent-runtime',
            tier: 'domain',
            missingRequiredModules: ['agent-runtime'],
          },
        },
      })

      // 2b. Enabling optional module `agent-mirage` succeeds (`implementedInModuleHost: true`), persists, and boots lazily on restart
      const mirageToggleOn = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' },
        body: JSON.stringify({
          enabledModules: [...profile.activeModules, 'agent-mirage'],
        }),
      })
      expect(mirageToggleOn.status).toBe(200)
      expect(await mirageToggleOn.json()).toMatchObject({
        requiresRestart: true,
        diff: { addedModules: ['agent-mirage'] },
      })

      // 3. Disabling optional `voice` while keeping `agent-mirage` enabled succeeds cleanly and leaves zero split-brain on restart
      const optionalToggle = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' },
        body: JSON.stringify({
          enabledModules: [...profile.activeModules.filter(id => id !== 'voice'), 'agent-mirage'],
        }),
      })
      expect(optionalToggle.status).toBe(200)
      expect(await optionalToggle.json()).toMatchObject({
        requiresRestart: true,
        diff: { addedModules: ['agent-mirage'], removedModules: ['voice'] },
      })
    } finally {
      await runtime.close()
    }

    // Verify restart honors both optional toggles cleanly (`voice` OFF, `agent-mirage` lazily booted ON)
    const runtimeAfter = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    try {
      expect(runtimeAfter.moduleHost.bootedModules).not.toContain('voice')
      expect(runtimeAfter.voice).toBeUndefined()
      expect(runtimeAfter.moduleHost.bootedModules).toContain('agent-mirage')
      expect(runtimeAfter.agentMirage).toBeDefined()
      const afterProfile = runtimeAfter.dataGovernance.getAssemblyProfile()
      expect(afterProfile.pendingRestart).toBe(false)
      expect(afterProfile.modules.every(mod => (
        mod.implementedInModuleHost ? mod.booted === mod.enabled : true
      ))).toBe(true)
    } finally {
      await runtimeAfter.close()
    }
  })
})
