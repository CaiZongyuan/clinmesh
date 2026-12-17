import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { activeHisOperationsResponseSchema } from '@clinmesh/contracts/his-operations'
import {
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  type AssemblyPresetId,
} from '@clinmesh/contracts/runtime-assembly'
import { describe, expect, it } from 'vitest'
import {
  applyMigrations,
  createDefaultRuntimeAssemblyProfile,
  getPresetDefaultEnabledModuleIds,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'

const SERVER_ENTRY_PATH = fileURLToPath(new URL('../src/index.ts', import.meta.url))
const TSX_IMPORT_URL = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href

const ORIGIN = 'http://localhost'
const AUTH_SECRET = 'sys01-boot-matrix-auth-secret-minimum-32-chars'
const CURSOR_SECRET = 'sys01-boot-matrix-cursor-secret-minimum-32-chars'
const SANDBOX_ADMIN_EMAIL = 'admin@demo.clinmesh.local'
const SANDBOX_DEMO_PASSWORD = 'Sys01-Sandbox-Demo-Password-2026!'
const LIVE_ADMIN_PASSWORD = 'Sys01-Live-Admin-Password-2026!'
const STARTUP_TIMEOUT_MS = 45_000

const MODEL_ENV_KEYS_FORBIDDEN_FOR_SYS05 = [
  'CLINMESH_AI_API_KEY',
  'CLINMESH_AI_BASE_URL',
  'CLINMESH_AI_BRIEF_MODEL',
  'CLINMESH_AI_CONSULTATION_MODEL',
  'CLINMESH_AI_CATALOG_ENRICHMENT_MODEL',
  'CLINMESH_AI_INVESTIGATION_MODEL',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DASHSCOPE_API_KEY',
  'GEMINI_API_KEY',
] as const

interface BootMatrixCombination {
  readonly preset: AssemblyPresetId
  readonly withAssistant: boolean
  readonly variantLabel: string
}

const SYS01_COMBINATIONS: readonly BootMatrixCombination[] = ASSEMBLY_PRESET_IDS.flatMap(preset => [
  { preset, withAssistant: true, variantLabel: '带助手' },
  { preset, withAssistant: false, variantLabel: '不带助手' },
])

async function allocateEphemeralPort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close(error => (error ? rejectClose(error) : resolveClose()))
  })
  return port
}

interface RealProcessBootResult {
  readonly preset: AssemblyPresetId
  readonly withAssistant: boolean
  readonly worldMode: 'sandbox' | 'live'
  readonly bootedModules: readonly string[]
  readonly operationCount: number
  readonly capabilitiesStatus?: number
}

async function bootPresetInRealProcess(options: {
  readonly preset: AssemblyPresetId
  readonly withAssistant: boolean
  readonly checkCapabilities?: boolean
}): Promise<RealProcessBootResult> {
  const { preset, withAssistant, checkCapabilities = false } = options
  const presetDef = ASSEMBLY_PRESET_DEFINITIONS[preset]
  const defaultModules = getPresetDefaultEnabledModuleIds({ preset })
  const enabledModules = withAssistant
    ? [...defaultModules]
    : defaultModules.filter(id => id !== 'agent-runtime')

  const tempDir = await mkdtemp(join(tmpdir(), `clinmesh-sys01-${preset}-${withAssistant ? 'ai' : 'noai'}-`))
  let child: ChildProcess | undefined
  let exited: Promise<unknown> | undefined

  try {
    const databasePath = join(tempDir, 'clinmesh.sqlite')
    const assemblyPath = join(tempDir, 'runtime-assembly.json')
    const adminEmail = presetDef.worldMode === 'sandbox'
      ? SANDBOX_ADMIN_EMAIL
      : `admin@${preset}-matrix.example`
    const adminPassword = presetDef.worldMode === 'sandbox'
      ? SANDBOX_DEMO_PASSWORD
      : LIVE_ADMIN_PASSWORD

    if (presetDef.worldMode === 'sandbox') {
      const db = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
      } finally {
        db.close()
      }
    } else {
      await initializeLiveWorld({
        databasePath,
        adminEmail,
        adminDisplayName: `矩阵管理员 ${preset}`,
        adminPassword,
        hospitalOrganizationId: `org-matrix-${preset}`,
        hospitalName: `合成矩阵医院 ${preset}`,
      })
    }

    const profile = createDefaultRuntimeAssemblyProfile({
      worldMode: presetDef.worldMode,
      capabilityScope: presetDef.capabilityScope,
      preset,
      enabledModules,
    })
    await writeFile(assemblyPath, `${JSON.stringify(profile, null, 2)}\n`, 'utf8')

    const port = await allocateEphemeralPort()

    // Intentionally construct a minimal clean environment with zero AI/model keys
    // and run with cwd=tempDir outside the repository so local .env files are never loaded.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: tempDir,
      NODE_ENV: 'production',
      CLINMESH_HOST: '127.0.0.1',
      CLINMESH_PORT: String(port),
      CLINMESH_PUBLIC_ORIGIN: ORIGIN,
      CLINMESH_TRUSTED_ORIGINS: ORIGIN,
      CLINMESH_DATABASE_PATH: databasePath,
      CLINMESH_RUNTIME_ASSEMBLY_PATH: assemblyPath,
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_METRICS_ENABLED: 'false',
      CLINMESH_LOCAL_CLI_PROVIDERS: 'false',
      CLINMESH_LOG_LEVEL: 'error',
      ...(presetDef.worldMode === 'sandbox'
        ? { CLINMESH_DEMO_PASSWORD: SANDBOX_DEMO_PASSWORD }
        : {}),
    }

    for (const forbiddenKey of MODEL_ENV_KEYS_FORBIDDEN_FOR_SYS05) {
      expect(env[forbiddenKey]).toBeUndefined()
    }

    child = spawn(process.execPath, ['--import', TSX_IMPORT_URL, SERVER_ENTRY_PATH], {
      cwd: tempDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    })
    exited = once(child, 'exit')

    let stdout = ''
    let stderr = ''
    child.stderr?.on('data', chunk => {
      stderr += String(chunk)
    })

    const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        rejectUrl(new Error(
          `[${preset}/${withAssistant ? 'with-assistant' : 'no-assistant'}] server startup timed out after ${STARTUP_TIMEOUT_MS}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ))
      }, STARTUP_TIMEOUT_MS)

      child!.stdout?.on('data', chunk => {
        stdout += String(chunk)
        const match = /ClinMesh listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)
        if (match) {
          clearTimeout(timer)
          resolveUrl(match[1]!)
        }
      })

      child!.once('error', error => {
        clearTimeout(timer)
        rejectUrl(error)
      })

      child!.once('exit', (code, signal) => {
        clearTimeout(timer)
        rejectUrl(new Error(
          `[${preset}/${withAssistant ? 'with-assistant' : 'no-assistant'}] server exited before listening (code=${String(code)}, signal=${String(signal)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ))
      })
    })

    const loginResponse = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
      },
      body: JSON.stringify({
        email: adminEmail,
        password: adminPassword,
      }),
    })
    const loginBodyText = await loginResponse.text()
    expect(loginResponse.status, `sign-in failed for ${preset}: ${loginBodyText}`).toBe(200)
    const setCookie = loginResponse.headers.get('set-cookie')
    const cookie = setCookie?.split(';', 1)[0] ?? ''
    expect(cookie.length, `missing session cookie for ${preset}`).toBeGreaterThan(0)

    const opsResponse = await fetch(`${baseUrl}/api/his/v1/operations`, {
      headers: {
        cookie,
        origin: ORIGIN,
      },
    })
    const opsRaw = await opsResponse.text()
    expect(opsResponse.status, `GET /api/his/v1/operations failed for ${preset}: ${opsRaw}`).toBe(200)
    const opsParsed = activeHisOperationsResponseSchema.parse(JSON.parse(opsRaw))

    expect(opsParsed.worldMode).toBe(presetDef.worldMode)
    expect(opsParsed.operations.length).toBeGreaterThan(0)
    expect(opsParsed.bootedModules.includes('agent-runtime')).toBe(withAssistant)

    const allowedOwners = new Set<string>(['kernel', ...opsParsed.bootedModules])
    for (const op of opsParsed.operations) {
      expect(allowedOwners.has(op.ownerModule), `unexpected owner ${op.ownerModule} in ${preset}`).toBe(true)
      expect(op.worlds).toContain(presetDef.worldMode)
    }

    let capabilitiesStatus: number | undefined
    if (checkCapabilities) {
      const capResponse = await fetch(`${baseUrl}/api/agents/capabilities`, {
        headers: {
          cookie,
          origin: ORIGIN,
        },
      })
      capabilitiesStatus = capResponse.status
      expect(capabilitiesStatus).toBe(200)
    }

    return {
      preset,
      withAssistant,
      worldMode: opsParsed.worldMode,
      bootedModules: opsParsed.bootedModules,
      operationCount: opsParsed.operations.length,
      ...(capabilitiesStatus === undefined ? {} : { capabilitiesStatus }),
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
    if (child && exited) {
      const killTimer = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
      }, 5_000)
      await exited.catch(() => undefined)
      clearTimeout(killTimer)
    }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

describe('SYS-01 & SYS-05: real-process assembly boot matrix', () => {
  it('SYS-01 预问诊独立装配进入带助手和不带助手矩阵', () => {
    expect(SYS01_COMBINATIONS.filter(item => item.preset === 'previsit-only').map(item => item.withAssistant)).toEqual([true, false])
  })

  it.each(SYS01_COMBINATIONS)(
    'SYS-01 真实进程启动矩阵：$preset（$variantLabel）独立进程启动并读取操作目录',
    async ({ preset, withAssistant }) => {
      const result = await bootPresetInRealProcess({ preset, withAssistant })
      if (preset === 'previsit-only') {
        expect(result.bootedModules).toContain('previsit')
        expect(result.bootedModules).not.toContain('outpatient')
      }
      expect(result.operationCount).toBeGreaterThan(0)
      expect(result.bootedModules.includes('agent-runtime')).toBe(withAssistant)
    },
    60_000,
  )

  it(
    'SYS-05 模型不可用时启动：不配置任何模型环境变量无阻启动全部六套装配并读取操作目录',
    async () => {
      // Run all 6 assemblies in bounded batches of 2 so CI runners stay within memory/CPU limits.
      const results: RealProcessBootResult[] = []
      for (let index = 0; index < ASSEMBLY_PRESET_IDS.length; index += 2) {
        const batch = ASSEMBLY_PRESET_IDS.slice(index, index + 2)
        const batchResults = await Promise.all(
          batch.map(preset => bootPresetInRealProcess({
            preset,
            withAssistant: true,
            checkCapabilities: true,
          })),
        )
        results.push(...batchResults)
      }

      expect(results.map(item => item.preset)).toEqual([...ASSEMBLY_PRESET_IDS])
      for (const item of results) {
        expect(item.operationCount).toBeGreaterThan(0)
        expect(item.bootedModules).toContain('agent-runtime')
        expect(item.capabilitiesStatus).toBe(200)
      }
    },
    180_000,
  )
})
