import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import { createRequestContextMiddleware, createWebBuildVersionReader } from '../src/http/app-runtime-handlers.ts'
import type { FhirRepository } from '../src/kernel/index.ts'
import type { IdentityPort } from '../src/modules/identity/ports.ts'
import type { RuntimeFhirInteropRuntime } from '../src/optional-plugin-ports.ts'

function createStubIdentityPort(overrides: Pick<IdentityPort, 'resolveSessionContext'>): IdentityPort {
  const unsupported = (): never => {
    throw new Error('Stub IdentityPort method not implemented for static-web test')
  }
  return {
    handle: unsupported,
    assertTrustedMutation: unsupported,
    doctorTaskContextStatus: unsupported,
    modelTaskContextStatus: unsupported,
    createAgentClient: unsupported,
    listAgentClients: unsupported,
    getAgentClient: unsupported,
    disableAgentClient: unsupported,
    createAgentGrant: unsupported,
    listAgentGrants: unsupported,
    getAgentGrant: unsupported,
    revokeAgentGrant: unsupported,
    resolveActorContext: unsupported,
    resolveRequestActor: unsupported,
    resolveReceiptActor: unsupported,
    resolveAdministratorActor: unsupported,
    resolveSystemActor: unsupported,
    tryResolveSystemActor: unsupported,
    resolveAgentCapabilityContext: unsupported,
    provisionDiagnosticSystemActors: unsupported,
    seedSyntheticAccounts: unsupported,
    selectRole: unsupported,
    resolveSessionContext: overrides.resolveSessionContext,
    responsibleDoctor: unsupported,
    activeStaffRoles: unsupported,
    listStaffAccounts: unsupported,
    createStaffAccount: unsupported,
    completeStaffActivation: unsupported,
    hasActiveAdministrator: unsupported,
    getLaunchSignatureMode: unsupported,
    exchangeLaunchContext: unsupported,
    hasActiveGrantProposeOperation: unsupported,
  }
}

function createStubFhirRuntime(resolveContext: RuntimeFhirInteropRuntime['resolveContext']): RuntimeFhirInteropRuntime {
  const repository = {} as FhirRepository
  return { repository, resolveContext }
}

describe('Web static application', () => {
  let webRoot: string

  beforeAll(async () => {
    webRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-'))
    await writeFile(
      join(webRoot, 'index.html'),
      '<!doctype html><html><body><div id="root">ClinMesh</div></body></html>',
      'utf8',
    )
  })

  afterAll(async () => {
    await rm(webRoot, { recursive: true })
  })

  it('isolates patient deep links and missing resources from staff routes', async () => {
    const patientRoot = await mkdtemp(join(tmpdir(), 'clinmesh-patient-'))
    try {
      await writeFile(join(patientRoot, 'index.html'), '患者检查结果')
      const app = createApp({ webRoot, patientRoot })
      const response = await app.request('/p/results')
      expect(await response.text()).toBe('患者检查结果')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect((await app.request('/p/assets/missing')).status).toBe(404)
      expect((await app.request('/p/missing.js')).status).toBe(404)
      expect((await createApp({ webRoot }).request('/p/results')).status).toBe(404)
    } finally {
      await rm(patientRoot, { recursive: true })
    }
  })

  it('returns the SPA entry point when a browser route is refreshed', async () => {
    const response = await createApp({ webRoot }).request('/registration')

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await response.text()).toContain('<div id="root">ClinMesh</div>')
  })

  it('keeps service paths and missing assets outside the SPA fallback', async () => {
    const responses = await Promise.all([
      createApp({ webRoot }).request('/api/missing'),
      createApp({ webRoot }).request('/fhir/R5/Patient'),
      createApp({ webRoot }).request('/assets/missing.js'),
    ])

    expect(responses.map(response => response.status)).toEqual([404, 404, 404])
  })

  it('sends the hashed Web entry build version on API and FHIR responses and refreshes after rebuild', async () => {
    const hashedWebRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-build-'))
    const indexPath = join(hashedWebRoot, 'index.html')
    try {
      await writeFile(
        indexPath,
        '<!doctype html><html><head><script type="module" crossorigin src="/assets/main-Abcd1234.js"></script></head><body><div id="root"></div></body></html>',
        'utf8',
      )
      const app = createApp({ webRoot: hashedWebRoot })

      const health = await app.request('/api/health')
      expect(health.status).toBe(200)
      expect(health.headers.get('x-clinmesh-web-build')).toBe('Abcd1234')

      const missingApi = await app.request('/api/missing')
      expect(missingApi.status).toBe(404)
      expect(missingApi.headers.get('x-clinmesh-web-build')).toBe('Abcd1234')

      const fhir = await app.request('/fhir/R5/Patient')
      expect(fhir.headers.get('x-clinmesh-web-build')).toBe('Abcd1234')

      // Simulate rebuilding the static bundle without restarting the server.
      await writeFile(
        indexPath,
        '<!doctype html><html><head><script src=\'/assets/main-ZyXw9876.js\' type=\'module\'></script></head><body><div id="root"></div></body></html>',
        'utf8',
      )
      const rebuiltHealth = await app.request('/api/health')
      expect(rebuiltHealth.headers.get('x-clinmesh-web-build')).toBe('ZyXw9876')

      // Removing the hashed entry script stops sending the header.
      await writeFile(
        indexPath,
        '<!doctype html><html><head><script type="module" src="/src/main.tsx"></script></head><body></body></html>',
        'utf8',
      )
      const devLikeHealth = await app.request('/api/health')
      expect(devLikeHealth.headers.get('x-clinmesh-web-build')).toBeNull()

      // Deleting index.html stops sending the header without breaking API responses.
      await rm(indexPath)
      const missingIndexHealth = await app.request('/api/health')
      expect(missingIndexHealth.status).toBe(200)
      expect(missingIndexHealth.headers.get('x-clinmesh-web-build')).toBeNull()
    } finally {
      await rm(hashedWebRoot, { recursive: true, force: true })
    }
  })

  it('ignores fake script tags inside HTML comments and inline script bodies', async () => {
    const hashedWebRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-comments-'))
    try {
      await writeFile(
        join(hashedWebRoot, 'index.html'),
        [
          '<!doctype html><html><head>',
          '<!-- <script type="module" src="/assets/main-FakeCmnt.js"></script> -->',
          '<script>const example = "<script type=\\"module\\" src=\\"/assets/main-FakeInln.js\\">"</script>',
          '<script type="module" crossorigin src="/assets/main-RealEnt1.js"></script>',
          '</head><body></body></html>',
        ].join('\n'),
        'utf8',
      )
      const response = await createApp({ webRoot: hashedWebRoot }).request('/api/health')
      expect(response.status).toBe(200)
      expect(response.headers.get('x-clinmesh-web-build')).toBe('RealEnt1')
    } finally {
      await rm(hashedWebRoot, { recursive: true, force: true })
    }
  })

  it('omits the Web build version header when webRoot is not mounted or index.html lacks an entry hash', async () => {
    const noWebRoot = await createApp().request('/api/health')
    expect(noWebRoot.status).toBe(200)
    expect(noWebRoot.headers.get('x-clinmesh-web-build')).toBeNull()

    const unhashedWebRoot = await createApp({ webRoot }).request('/api/health')
    expect(unhashedWebRoot.status).toBe(200)
    expect(unhashedWebRoot.headers.get('x-clinmesh-web-build')).toBeNull()

    const metrics = await createApp({ webRoot }).request('/metrics')
    expect(metrics.status).toBe(404)
    expect(metrics.headers.get('x-clinmesh-web-build')).toBeNull()
  })

  it('preserves X-Content-Type-Options and handles empty, wildcard, existing, and custom CORS expose headers', async () => {
    const hashedWebRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-headers-'))
    try {
      await writeFile(
        join(hashedWebRoot, 'index.html'),
        '<!doctype html><html><head><script type="module" src="/assets/main-SafeHdr1.js"></script></head><body></body></html>',
        'utf8',
      )
      const app = new Hono()
      app.use('*', createRequestContextMiddleware(undefined, createWebBuildVersionReader(hashedWebRoot)))
      app.get('/api/cors-custom', context => {
        context.header('X-Content-Type-Options', 'nosniff')
        context.header('Access-Control-Allow-Origin', 'https://example.org')
        context.header('Access-Control-Expose-Headers', 'X-Custom-Header')
        return context.json({ ok: true })
      })
      app.get('/api/cors-empty', context => {
        context.header('Access-Control-Allow-Origin', 'https://example.org')
        return context.json({ ok: true })
      })
      app.get('/api/cors-wildcard', context => {
        context.header('Access-Control-Allow-Origin', 'https://example.org')
        context.header('Access-Control-Expose-Headers', '*')
        return context.json({ ok: true })
      })
      app.get('/api/cors-present', context => {
        context.header('Access-Control-Allow-Origin', 'https://example.org')
        context.header('Access-Control-Expose-Headers', 'x-clinmesh-web-build, X-Other')
        return context.json({ ok: true })
      })

      const custom = await app.request('/api/cors-custom')
      expect(custom.headers.get('x-content-type-options')).toBe('nosniff')
      expect(custom.headers.get('access-control-allow-origin')).toBe('https://example.org')
      expect(custom.headers.get('x-clinmesh-web-build')).toBe('SafeHdr1')
      expect(custom.headers.get('access-control-expose-headers')).toBe('X-Custom-Header, X-ClinMesh-Web-Build')

      const empty = await app.request('/api/cors-empty')
      expect(empty.headers.get('access-control-expose-headers')).toBe('X-ClinMesh-Web-Build')

      const wildcard = await app.request('/api/cors-wildcard')
      expect(wildcard.headers.get('access-control-expose-headers')).toBe('*')

      const present = await app.request('/api/cors-present')
      expect(present.headers.get('access-control-expose-headers')).toBe('x-clinmesh-web-build, X-Other')
    } finally {
      await rm(hashedWebRoot, { recursive: true, force: true })
    }
  })

  it('includes the Web build version header on HIS and FHIR 500 error responses handled by createApp', async () => {
    const hashedWebRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-err-'))
    const originalError = console.error
    console.error = () => undefined
    try {
      await writeFile(
        join(hashedWebRoot, 'index.html'),
        '<!doctype html><html><head><script type="module" src="/assets/main-ErrHdr01.js"></script></head><body></body></html>',
        'utf8',
      )
      const hisApp = createApp({
        webRoot: hashedWebRoot,
        identity: createStubIdentityPort({
          resolveSessionContext() {
            throw new Error('synthetic HIS failure')
          },
        }),
      })
      const hisResponse = await hisApp.request('/api/auth/context')
      expect(hisResponse.status).toBe(500)
      expect(hisResponse.headers.get('x-clinmesh-web-build')).toBe('ErrHdr01')
      expect(hisResponse.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/)

      const fhirApp = createApp({
        webRoot: hashedWebRoot,
        fhir: createStubFhirRuntime(() => {
          throw new Error('synthetic FHIR failure')
        }),
      })
      const fhirResponse = await fhirApp.request('/fhir/R5/Patient/synthetic-id')
      expect(fhirResponse.status).toBe(500)
      expect(fhirResponse.headers.get('content-type')).toContain('application/fhir+json')
      expect(fhirResponse.headers.get('x-clinmesh-web-build')).toBe('ErrHdr01')
      expect(fhirResponse.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/)
    } finally {
      console.error = originalError
      await rm(hashedWebRoot, { recursive: true, force: true })
    }
  })
})
