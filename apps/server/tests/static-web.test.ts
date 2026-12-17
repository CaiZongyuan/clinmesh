import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'

describe('Web static application', () => {
  let webRoot: string

  beforeAll(async () => {
    webRoot = await mkdtemp(join(tmpdir(), 'clinmesh-web-'))
    await mkdir(join(webRoot, 'assets'))
    await writeFile(
      join(webRoot, 'index.html'),
      '<!doctype html><html><body><div id="root">ClinMesh</div></body></html>',
      'utf8',
    )
    await writeFile(join(webRoot, 'assets/app.js'), 'console.log("ok")\n', 'utf8')
  })

  afterAll(async () => {
    await rm(webRoot, { recursive: true })
  })

  it('returns the SPA entry point with no-cache when root or a browser route is refreshed', async () => {
    const [rootRes, routeRes, assetRes] = await Promise.all([
      createApp({ webRoot }).request('/'),
      createApp({ webRoot }).request('/registration'),
      createApp({ webRoot }).request('/assets/app.js'),
    ])

    for (const response of [rootRes, routeRes]) {
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(response.headers.get('cache-control')).toBe('no-cache')
      expect(await response.text()).toContain('<div id="root">ClinMesh</div>')
    }
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('cache-control')).not.toBe('no-cache')
  })

  it('keeps service paths and missing assets outside the SPA fallback', async () => {
    const responses = await Promise.all([
      createApp({ webRoot }).request('/api/missing'),
      createApp({ webRoot }).request('/fhir/R5/Patient'),
      createApp({ webRoot }).request('/assets/missing.js'),
    ])

    expect(responses.map(response => response.status)).toEqual([404, 404, 404])
  })
})
