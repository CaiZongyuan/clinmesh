import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import type { ModuleHost } from '../src/kernel/index.ts'
import type { IdentityPort } from '../src/modules/identity/ports.ts'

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

  it('preserves X-Content-Type-Options and exposes the build header alongside existing CORS headers', async () => {
    const hashedWebRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-headers-'))
    try {
      await writeFile(
        join(hashedWebRoot, 'index.html'),
        '<!doctype html><html><head><script type="module" src="/assets/main-SafeHdr1.js"></script></head><body></body></html>',
        'utf8',
      )
      const customModuleHost = {
        demoProfile: 'm1-outpatient',
        worldMode: 'sandbox',
        mountRoutes(target) {
          target.get('/api/custom-headers', context => {
            context.header('X-Content-Type-Options', 'nosniff')
            context.header('Access-Control-Allow-Origin', 'https://example.org')
            context.header('Access-Control-Expose-Headers', 'X-Custom-Header')
            return context.json({ ok: true })
          })
        },
      } as Partial<ModuleHost> as ModuleHost
      const app = createApp({
        webRoot: hashedWebRoot,
        moduleHost: customModuleHost,
      })

      const response = await app.request('/api/custom-headers')
      expect(response.status).toBe(200)
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('access-control-allow-origin')).toBe('https://example.org')
      expect(response.headers.get('x-clinmesh-web-build')).toBe('SafeHdr1')
      const exposed = response.headers.get('access-control-expose-headers') ?? ''
      expect(exposed).toContain('X-Custom-Header')
      expect(exposed).toContain('X-ClinMesh-Web-Build')
    } finally {
      await rm(hashedWebRoot, { recursive: true, force: true })
    }
  })

  it('includes the Web build version header on 500 error responses handled by createApp', async () => {
    const hashedWebRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-err-'))
    const originalError = console.error
    console.error = () => undefined
    try {
      await writeFile(
        join(hashedWebRoot, 'index.html'),
        '<!doctype html><html><head><script type="module" src="/assets/main-ErrHdr01.js"></script></head><body></body></html>',
        'utf8',
      )
      const failingIdentity = {
        resolveSessionContext() {
          throw new Error('synthetic failure')
        },
      } as Partial<IdentityPort> as IdentityPort
      const app = createApp({
        webRoot: hashedWebRoot,
        identity: failingIdentity,
      })

      const response = await app.request('/api/auth/context')
      expect(response.status).toBe(500)
      expect(response.headers.get('x-clinmesh-web-build')).toBe('ErrHdr01')
      expect(response.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/)
    } finally {
      console.error = originalError
      await rm(hashedWebRoot, { recursive: true, force: true })
    }
  })
})
