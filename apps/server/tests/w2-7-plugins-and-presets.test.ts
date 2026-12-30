import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CLINMESH_MODULE_CATALOG,
  DEFAULT_ENABLED_MODULE_IDS,
  FULL_HOSPITAL_DEFAULT_OPTIONAL_MODULE_IDS,
  ModuleLoaderError,
  NON_OPTIONAL_MODULE_IDS,
  OPTIONAL_PLUGIN_MODULE_IDS,
  SPECIALIST_LITE_DEFAULT_OPTIONAL_MODULE_IDS,
  getPresetDefaultEnabledModuleIds,
  type OptionalPluginModuleId,
} from '../src/kernel/index.ts'
import {
  DEFAULT_ENABLED_MODULE_IDS as DATA_GOV_DEFAULT_ENABLED_MODULE_IDS,
} from '../src/modules/data-governance/index.ts'
import {
  isOptionalPluginInstalled,
  loadOptionalPluginEntry,
} from '../src/optional-plugin-loader.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const SERVER_MODULES_DIR = resolve(REPO_ROOT, 'apps/server/src/modules')

const EXTRACTED_PLUGIN_IDS = [
  'collaboration-canvas',
  'remote-distribution',
  'imaging-viewer',
  'lakehouse',
  'medical-spatial',
] as const satisfies readonly OptionalPluginModuleId[]

async function signIn(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  password: string,
  email: string,
): Promise<string> {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ email, password }),
  })
  expect(response.status).toBe(200)
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
}

/**
 * Creates a symlinked modules root directory that omits `omittedPlugins`,
 * proving real filesystem deletion behavior without mutating the repository.
 */
async function createPrunedModulesRoot(
  baseDir: string,
  omittedPlugins: readonly string[],
): Promise<string> {
  const prunedDir = join(baseDir, 'pruned-server-modules')
  await mkdir(prunedDir, { recursive: true })
  const omitted = new Set(omittedPlugins)
  for (const entry of await readdir(SERVER_MODULES_DIR)) {
    if (omitted.has(entry)) continue
    await symlink(join(SERVER_MODULES_DIR, entry), join(prunedDir, entry))
  }
  return prunedDir
}

/**
 * Creates a symlinked isolated copy of `apps/server` or `apps/web` inside a
 * temp workspace root where `omittedPlugins` directories do not exist at all,
 * so real `vite build` proves the codebase compiles cleanly without them.
 */
async function createPrunedBuildWorkspace(
  tempRoot: string,
  omittedPlugins: readonly string[],
): Promise<{
  readonly workspaceRoot: string
  readonly serverRoot: string
  readonly serverModulesDir: string
  readonly webRoot: string
}> {
  const workspaceRoot = join(tempRoot, 'workspace')
  const appsDir = join(workspaceRoot, 'apps')
  const serverRoot = join(appsDir, 'server')
  const serverSrc = join(serverRoot, 'src')
  const serverModulesDir = join(serverSrc, 'modules')
  const webRoot = join(appsDir, 'web')
  const webSrc = join(webRoot, 'src')
  const webPluginsDir = join(webSrc, 'plugins')

  await mkdir(serverModulesDir, { recursive: true })
  await mkdir(webPluginsDir, { recursive: true })

  // Root-level symlinks (data, node_modules, packages, configs)
  for (const entry of ['data', 'node_modules', 'packages', 'package.json', 'pnpm-workspace.yaml', 'tsconfig.base.json']) {
    const srcPath = join(REPO_ROOT, entry)
    if (existsSync(srcPath)) {
      await symlink(srcPath, join(workspaceRoot, entry))
    }
  }

  const omitted = new Set(omittedPlugins)

  // Copy server & web source trees (fast, pure TS/TSX) and physically remove omitted plugin dirs
  // so Rollup/Vite never resolves symlinks back into REPO_ROOT.
  for (const entry of await readdir(join(REPO_ROOT, 'apps/server'))) {
    if (entry === 'src' || entry === 'dist') continue
    const srcPath = join(REPO_ROOT, 'apps/server', entry)
    const dstPath = join(serverRoot, entry)
    if (entry === 'vite.config.ts') {
      await cp(srcPath, dstPath)
    } else {
      await symlink(srcPath, dstPath)
    }
  }
  await cp(join(REPO_ROOT, 'apps/server/src'), serverSrc, { recursive: true })
  for (const pluginId of omitted) {
    await rm(join(serverModulesDir, pluginId), { recursive: true, force: true })
  }

  for (const entry of await readdir(join(REPO_ROOT, 'apps/web'))) {
    if (entry === 'src' || entry === 'dist') continue
    const srcPath = join(REPO_ROOT, 'apps/web', entry)
    const dstPath = join(webRoot, entry)
    if (entry === 'vite.config.ts' || entry === 'index.html' || entry === 'widget-runtime') {
      await cp(srcPath, dstPath, { recursive: true })
    } else {
      await symlink(srcPath, dstPath)
    }
  }
  await cp(join(REPO_ROOT, 'apps/web/src'), webSrc, { recursive: true })
  for (const pluginId of omitted) {
    await rm(join(webPluginsDir, pluginId), { recursive: true, force: true })
  }

  return { workspaceRoot, serverRoot, serverModulesDir, webRoot }
}

describe('W2-7: optional plugins extraction, unified preset defaults & deletability', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('unifies preset defaults across all 9 optional plugins and eliminates DEFAULT_ENABLED_MODULE_IDS vs startup-seed divergence', async () => {
    expect(CLINMESH_MODULE_CATALOG).toHaveLength(24)
    expect([...OPTIONAL_PLUGIN_MODULE_IDS]).toEqual([
      'drg-cn',
      'remote-distribution',
      'voice',
      'fhir-interop',
      'collaboration-canvas',
      'imaging-viewer',
      'lakehouse',
      'agent-mirage',
      'medical-spatial',
    ])
    expect([...NON_OPTIONAL_MODULE_IDS]).toHaveLength(15)

    // Zero divergence between kernel DEFAULT_ENABLED_MODULE_IDS and data-governance re-export
    expect(DATA_GOV_DEFAULT_ENABLED_MODULE_IDS).toBe(DEFAULT_ENABLED_MODULE_IDS)

    // Exact sandbox × full-hospital optional plugin defaults
    expect([...FULL_HOSPITAL_DEFAULT_OPTIONAL_MODULE_IDS]).toEqual([
      'drg-cn',
      'voice',
      'fhir-interop',
      'imaging-viewer',
    ])
    expect([...SPECIALIST_LITE_DEFAULT_OPTIONAL_MODULE_IDS]).toEqual([])

    const fullHospitalDefaults = getPresetDefaultEnabledModuleIds({ preset: 'full-hospital' })
    expect(fullHospitalDefaults).toEqual([...DEFAULT_ENABLED_MODULE_IDS])
    expect(fullHospitalDefaults).toEqual(expect.arrayContaining(['drg-cn', 'voice', 'fhir-interop', 'imaging-viewer']))
    for (const offByDefault of ['collaboration-canvas', 'remote-distribution', 'lakehouse', 'agent-mirage', 'medical-spatial'] as const) {
      expect(fullHospitalDefaults).not.toContain(offByDefault)
    }

    // specialist-lite and ALL live pilot presets have all 8 optional plugins OFF
    for (const preset of ['specialist-lite', 'p-01', 'p-02', 'p-03'] as const) {
      const defaults = getPresetDefaultEnabledModuleIds({ preset })
      for (const optId of OPTIONAL_PLUGIN_MODULE_IDS) {
        expect(defaults, `${preset} must default ${optId} OFF`).not.toContain(optId)
      }
    }
    expect(
      getPresetDefaultEnabledModuleIds({ worldMode: 'live', capabilityScope: 'full-hospital' })
        .filter(id => (OPTIONAL_PLUGIN_MODULE_IDS as readonly string[]).includes(id)),
    ).toEqual([])

    // Fresh runtime boot matches DEFAULT_ENABLED_MODULE_IDS with zero divergence
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-7-defaults-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect([...runtime.moduleHost.bootedModules].toSorted()).toEqual([...DEFAULT_ENABLED_MODULE_IDS].toSorted())
    expect(runtime.imagingViewer).toEqual({ enabled: true })
    expect(runtime.collaborationCanvas).toBeUndefined()
    expect(runtime.openArtifact).toBeUndefined()
    expect(runtime.remoteDistribution).toBeUndefined()
    expect(runtime.lakehouse).toBeUndefined()
    expect(runtime.agentMirage).toBeUndefined()
    expect(runtime.medicalSpatial).toBeUndefined()

    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // Disabled plugins return 503 MODULE_DISABLED
    for (const [path, expectedModule] of [
      ['/api/open-artifact/status', 'collaboration-canvas'],
      ['/api/data/v1/remotes', 'remote-distribution'],
      ['/api/data/v1/remotes/local-dev/packs', 'remote-distribution'],
      ['/api/data/v1/lakehouse/status', 'lakehouse'],
      ['/api/agent/mirage/v1/status', 'agent-mirage'],
      ['/api/medical-spatial/v1/status', 'medical-spatial'],
    ] as const) {
      const resp = await runtime.app.request(path, { headers: { cookie: adminCookie } })
      expect(resp.status, `${path} should be 503`).toBe(503)
      expect(await resp.json()).toMatchObject({
        error: {
          code: 'MODULE_DISABLED',
          message: expect.stringContaining(`"${expectedModule}"`),
        },
      })
    }

    // Local pack management stays active in data-governance core when remote-distribution is OFF
    const packsResp = await runtime.app.request('/api/data/v1/packs', { headers: { cookie: adminCookie } })
    expect(packsResp.status).toBe(200)

    // GET /api/his/v1/operations exposes bootedModules for frontend PluginRegistryProvider
    const opsResp = await runtime.app.request('/api/his/v1/operations', { headers: { cookie: adminCookie } })
    expect(opsResp.status).toBe(200)
    const opsPayload = await opsResp.json() as { bootedModules: string[] }
    expect(opsPayload.bootedModules).toContain('imaging-viewer')
    expect(opsPayload.bootedModules).not.toContain('collaboration-canvas')
    expect(opsPayload.bootedModules).not.toContain('remote-distribution')
    expect(opsPayload.bootedModules).not.toContain('lakehouse')
    expect(opsPayload.bootedModules).not.toContain('medical-spatial')
  })

  it('rejects enabling missing plugins with PLUGIN_NOT_INSTALLED while booting cleanly when missing plugins stay disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-7-missing-'))
    tempDirs.push(dir)
    const prunedModulesDir = await createPrunedModulesRoot(dir, EXTRACTED_PLUGIN_IDS)

    for (const missingId of EXTRACTED_PLUGIN_IDS) {
      expect(isOptionalPluginInstalled(missingId, { pluginsRootDir: prunedModulesDir })).toBe(false)
      await expect(
        loadOptionalPluginEntry(missingId, { pluginsRootDir: prunedModulesDir }),
      ).rejects.toSatisfy((error: unknown) => (
        error instanceof ModuleLoaderError
        && error.code === 'PLUGIN_NOT_INSTALLED'
        && error.moduleId === missingId
      ))
    }
    expect(isOptionalPluginInstalled('drg-cn', { pluginsRootDir: prunedModulesDir })).toBe(true)

    // 1. Booting with all 4 missing plugins disabled succeeds cleanly
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh-disabled.sqlite'),
      demoPassword: password,
      enabledModules: ['drg-cn', 'voice', 'fhir-interop'],
      migrationMode: 'apply',
      pluginsRootDir: prunedModulesDir,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.safeMode).toBe(false)
    expect(runtime.moduleHost.bootedModules).not.toContain('imaging-viewer')
    expect(runtime.moduleHost.bootedModules).not.toContain('collaboration-canvas')
    expect(runtime.moduleHost.bootedModules).not.toContain('remote-distribution')
    expect(runtime.moduleHost.bootedModules).not.toContain('lakehouse')
    expect(runtime.moduleHost.bootedModules).not.toContain('medical-spatial')

    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // Assembly profile reports installed: false for missing optional plugins
    const profileResp = await runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })
    expect(profileResp.status).toBe(200)
    const profileBody = await profileResp.json() as {
      activeModules: string[]
      modules: Array<{ id: string; installed?: boolean }>
    }
    for (const missingId of EXTRACTED_PLUGIN_IDS) {
      expect(profileBody.modules.find(m => m.id === missingId)?.installed).toBe(false)
    }
    expect(profileBody.modules.find(m => m.id === 'drg-cn')?.installed).toBe(true)

    // PUT /api/assembly/v1/profile enabling a missing plugin returns 400 PLUGIN_NOT_INSTALLED
    for (const missingId of EXTRACTED_PLUGIN_IDS) {
      const putResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
        body: JSON.stringify({
          enabledModules: [...profileBody.activeModules, missingId],
        }),
      })
      expect(putResp.status, `PUT enabling missing ${missingId} must return 400`).toBe(400)
      expect(await putResp.json()).toMatchObject({
        error: {
          code: 'PLUGIN_NOT_INSTALLED',
          details: { missingPlugins: [missingId] },
        },
      })
    }

    // 2. Direct boot with a missing plugin enabled fails closed with ModuleLoaderError(PLUGIN_NOT_INSTALLED)
    await expect(
      createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(dir, 'clinmesh-missing-enabled.sqlite'),
        demoPassword: password,
        enabledModules: ['collaboration-canvas'],
        migrationMode: 'apply',
        pluginsRootDir: prunedModulesDir,
        trustedOrigins: ['http://localhost'],
      }),
    ).rejects.toSatisfy((error: unknown) => (
      error instanceof ModuleLoaderError
      && error.code === 'PLUGIN_NOT_INSTALLED'
      && error.moduleId === 'collaboration-canvas'
    ))
  })

  it('proves deletability: removing all 4 extracted plugin directories still builds server & web via Vite, boots server cleanly, and keeps heavy plugin deps out of main web bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-7-deletable-'))
    tempDirs.push(dir)

    const { serverRoot, serverModulesDir, webRoot } = await createPrunedBuildWorkspace(
      dir,
      EXTRACTED_PLUGIN_IDS,
    )

    // Confirm directories are truly absent in the build workspace
    for (const pluginId of EXTRACTED_PLUGIN_IDS) {
      expect(existsSync(join(serverModulesDir, pluginId))).toBe(false)
      expect(existsSync(join(webRoot, 'src/plugins', pluginId))).toBe(false)
    }

    const serverViteBin = resolve(REPO_ROOT, 'apps/server/node_modules/.bin/vite')
    const webViteBin = resolve(REPO_ROOT, 'apps/web/node_modules/.bin/vite')

    // 1. Build @clinmesh/server with all 4 plugin directories deleted
    await execFileAsync(serverViteBin, ['build'], {
      cwd: serverRoot,
      env: { ...process.env, NODE_ENV: 'production' },
      maxBuffer: 10 * 1024 * 1024,
    })
    expect(existsSync(join(serverRoot, 'dist/index.js'))).toBe(true)

    // 2. Build @clinmesh/web with all 4 plugin directories deleted
    await execFileAsync(webViteBin, ['build'], {
      cwd: webRoot,
      env: { ...process.env, NODE_ENV: 'production' },
      maxBuffer: 10 * 1024 * 1024,
    })
    const webAssetsDir = join(webRoot, 'dist/assets')
    const assetFiles = await readdir(webAssetsDir)
    const mainBundleName = assetFiles.find(file => /^main-.*\.js$/.test(file))
    expect(mainBundleName).toBeDefined()
    expect(assetFiles.some(file => file.includes('openseadragon'))).toBe(false)
    const mainBundleText = await readFile(join(webAssetsDir, mainBundleName!), 'utf8')
    expect(mainBundleText).not.toContain('embedArtifact')
    expect(mainBundleText).not.toContain('openseadragon.min')

    // 3. Boot runtime against the pruned server modules directory and verify /api/health
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'pruned-boot.sqlite'),
      demoPassword: `Test-${randomUUID()}-Aa1!`,
      enabledModules: [],
      migrationMode: 'apply',
      pluginsRootDir: serverModulesDir,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    const healthResp = await runtime.app.request('/api/health')
    expect(healthResp.status).toBe(200)
    expect(await healthResp.json()).toMatchObject({ status: 'ok', service: 'clinmesh-server' })
  }, 180_000)

  it('allows imaging-viewer to be disabled independently without breaking diagnostics core routes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-7-imaging-off-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      enabledModules: ['drg-cn', 'voice', 'fhir-interop'],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.bootedModules).toContain('diagnostics')
    expect(runtime.moduleHost.bootedModules).not.toContain('imaging-viewer')
    expect(runtime.imagingViewer).toBeUndefined()

    const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    const studyResp = await runtime.app.request('/api/his/v1/imaging-studies/nonexistent-study', {
      headers: { cookie: doctorCookie },
    })
    // Route stays mounted in diagnostics core (404 not found, NEVER 503 MODULE_DISABLED)
    expect(studyResp.status).toBe(404)
    expect((await studyResp.json()) as { error?: { code?: string } }).not.toMatchObject({
      error: { code: 'MODULE_DISABLED' },
    })
  })
})
