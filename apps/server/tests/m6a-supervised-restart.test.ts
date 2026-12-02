import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

  it('flushes HTTP 200 supervised restart response, stops HTTP listener, closes runtime cleanly, and exits with code 75', async () => {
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
    expect(billingModule?.requiredBy).toEqual(expect.arrayContaining(['inpatient', 'outpatient']))

    // Trigger supervised restart over real HTTP and confirm response completes BEFORE exit(75)
    const restartResp = await fetch(`${baseUrl}/api/assembly/v1/restart`, {
      method: 'POST',
      headers: {
        cookie,
        origin: 'http://127.0.0.1',
      },
    })
    expect(restartResp.status).toBe(200)
    expect(await restartResp.json()).toEqual({
      accepted: true,
      mode: 'supervised',
    })
    events.push('http-response-received')

    await exited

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

  it('surfaces Safe-Mode Rollback diagnostics in GET /api/assembly/v1/profile when boot rollback occurred', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m6a-safemode-'))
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
    })

    try {
      runtime.dataGovernance.setBootSafeModeState(true, {
        failedModuleId: 'lakehouse',
        reason: 'DuckDB native binding missing on host',
        rolledBackAt: '2026-12-02T03:00:00.000Z',
        attemptedModules: ['identity', 'hospital-catalog', 'data-governance', 'lakehouse'],
      })

      const profile = runtime.dataGovernance.getAssemblyProfile()
      expect(profile.safeMode).toBe(true)
      expect(profile.safeModeReason).toBe('DuckDB native binding missing on host')
      expect(profile.failedModules).toEqual(['lakehouse'])
      expect(profile.lastBootRollback?.failedModuleId).toBe('lakehouse')
      expect(profile.supervisedRestartAvailable).toBe(false)
    } finally {
      await runtime.close()
    }
  })
})
