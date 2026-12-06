import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/modules/data-governance/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

describe('Wave 2 full-runtime integration (clinical-data + research + compute)', () => {
  const dirs: string[] = []
  const runtimes: Array<{ close: () => Promise<void> }> = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  async function signIn(
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    email: string,
    password: string,
  ): Promise<string> {
    const resp = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email, password }),
    })
    expect(resp.status).toBe(200)
    return resp.headers.get('set-cookie')!.split(';', 1)[0]!
  }

  it('boots clinical-data, research, and compute in createClinMeshRuntime with working HTTP routes and secrets persistence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-wave2-rt-'))
    dirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'wave2-runtime-test-auth-secret-32-chars',
      cursorSecret: 'wave2-runtime-test-cursor-secret-32-chars',
      databasePath: join(dir, 'hospital.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.bootedModules).toEqual(
      expect.arrayContaining(['clinical-data', 'compute', 'research']),
    )
    expect(runtime.clinicalData).toBeDefined()
    expect(runtime.compute).toBeDefined()
    expect(runtime.research).toBeDefined()

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)

    // 1. clinical-data HTTP route responds 200 for administrator
    const recordsResp = await runtime.app.request('/api/clinical-data/v1/records', {
      headers: { cookie: adminCookie },
    })
    expect(recordsResp.status).toBe(200)

    // 2. compute HTTP providers route responds 200 for administrator
    const providersResp = await runtime.app.request('/api/compute/v1/providers', {
      headers: { cookie: adminCookie },
    })
    expect(providersResp.status).toBe(200)

    // 3. research HTTP source config & protected local 0o600 secret persistence work without leaking key
    const configUpdateResp = await runtime.app.request('/api/research/v1/sources/config', {
      method: 'PUT',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        pubmed: {
          enabled: true,
          email: 'researcher@clinmesh.local',
          apiKey: 'secret-ncbi-key-12345',
        },
      }),
    })
    expect(configUpdateResp.status).toBe(200)
    const configBodyText = await configUpdateResp.text()
    expect(configBodyText).not.toContain('secret-ncbi-key-12345')
    const configJson = JSON.parse(configBodyText) as {
      pubmed: { hasApiKey: boolean }
      guidelineCorpusAvailable: boolean
      guidelineSourceCount: number
    }
    expect(configJson.pubmed.hasApiKey).toBe(true)
    expect(configJson.guidelineCorpusAvailable).toBe(false)
    expect(configJson.guidelineSourceCount).toBe(0)
  })

  it('returns 503 MODULE_DISABLED when optional compute and research modules are disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-wave2-disabled-'))
    dirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'wave2-disabled-auth-secret-32-chars-min',
      cursorSecret: 'wave2-disabled-cursor-secret-32-chars-min',
      databasePath: join(dir, 'hospital.sqlite'),
      demoPassword: password,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.bootedModules).toContain('clinical-data')
    expect(runtime.moduleHost.bootedModules).not.toContain('compute')
    expect(runtime.moduleHost.bootedModules).not.toContain('research')
    expect(runtime.compute).toBeUndefined()
    expect(runtime.research).toBeUndefined()

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)

    const computeResp = await runtime.app.request('/api/compute/v1/providers', {
      headers: { cookie: adminCookie },
    })
    expect(computeResp.status).toBe(503)
    expect(await computeResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })

    const researchResp = await runtime.app.request('/api/research/v1/sources/config', {
      headers: { cookie: adminCookie },
    })
    expect(researchResp.status).toBe(503)
    expect(await researchResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
  })
})
