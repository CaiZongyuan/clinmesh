import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeDaemon, type FakeDaemon } from '@open-artifact/harness-kit/testing'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEPLOYMENT_POLICY_ERROR_CODE,
  DeploymentPolicyError,
  OPTIONAL_PLUGIN_MODULE_IDS,
  capabilityMatrixResponseSchema,
  createDefaultDeploymentPolicy,
} from '../src/kernel/index.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const TEST_PASSWORD = 'synthetic-batch-b-password'
const TEST_AUTH_DEFAULTS = {
  authBaseUrl: 'http://localhost',
  authSecret: 'synthetic-batch-b-auth-secret-32-chars-minimum',
  cursorSecret: 'synthetic-batch-b-cursor-secret-32-chars-min',
  trustedOrigins: ['http://localhost'],
  demoPassword: TEST_PASSWORD,
  migrationMode: 'apply' as const,
  passwordHasher: FAST_TEST_PASSWORD_HASHER,
  skipStartupExamVerification: true,
}
const tempDirs: string[] = []
const fakeDaemons: FakeDaemon[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(fakeDaemons.splice(0).map(daemon => daemon.close()))
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function signIn(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  email: string,
): Promise<string> {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    body: JSON.stringify({ email, password: TEST_PASSWORD }),
  })
  expect(response.status).toBe(200)
  const setCookie = response.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';')[0]!
}

async function updatePolicy(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  adminCookie: string,
  patch: Record<string, unknown>,
  idempotencyKey: string,
) {
  const response = await app.request('/api/his/v1/admin/deployment-policy', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      cookie: adminCookie,
      origin: 'http://localhost',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify(patch),
  })
  expect(response.status).toBe(200)
  return response.json()
}

describe('W2-7 × W2-8 插件出口部署策略接线与 9 插件能力矩阵端到端回归', () => {
  it('在 /api/assembly/v1/capabilities 动态回显全部 9 个可选插件，并在 plugin-write-business-db 关闭时阻断 PUT /api/assembly/v1/profile 开启 collaboration-canvas', async () => {
    const dir = makeTempDir('clinmesh-batch-b-cap-profile-')
    const runtime = await createClinMeshRuntime({
      ...TEST_AUTH_DEFAULTS,
      databasePath: ':memory:',
      deploymentPolicy: {
        ...createDefaultDeploymentPolicy('sandbox', { isDevelopmentMode: true }),
        pluginWriteBusinessDb: false,
      },
      dataGovernance: {
        runtimeDataDir: dir,
      },
    })

    try {
      const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')

      // 1. 能力矩阵列出全部 9 个 optional 插件及默认启停状态
      const capResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: adminCookie },
      })
      expect(capResp.status).toBe(200)
      const cap = capabilityMatrixResponseSchema.parse(await capResp.json())

      expect(cap.plugins).toHaveLength(9)
      expect(cap.plugins.map(p => p.moduleId)).toEqual([...OPTIONAL_PLUGIN_MODULE_IDS])
      expect(Object.fromEntries(cap.plugins.map(p => [p.moduleId, p.enabled]))).toEqual({
        'drg-cn': true,
        'remote-distribution': false,
        voice: true,
        'fhir-interop': true,
        'collaboration-canvas': false,
        'imaging-viewer': true,
        lakehouse: false,
        'agent-mirage': false,
        'medical-spatial': false,
      })
      expect(cap.deploymentPolicy.find(item => item.item === 'plugin-write-business-db')?.allowed).toBe(false)

      // 2. plugin-write-business-db 关闭时，通过 PUT /api/assembly/v1/profile 开启 collaboration-canvas 返回 403 DEPLOYMENT_POLICY_DISABLED
      const currentProfileResp = await runtime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie },
      })
      expect(currentProfileResp.status).toBe(200)
      const currentProfile = await currentProfileResp.json() as {
        desiredProfile: { enabledModules: string[] }
      }
      const nextWithCanvas = [...new Set([...currentProfile.desiredProfile.enabledModules, 'collaboration-canvas'])]

      const blockedEnableResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ enabledModules: nextWithCanvas }),
      })
      expect(blockedEnableResp.status).toBe(403)
      const blockedBody = await blockedEnableResp.json() as {
        error: { code: string; message: string; details?: { policyKey?: string } }
      }
      expect(blockedBody.error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect(blockedBody.error.details?.policyKey).toBe('plugin-write-business-db')
      expect(blockedBody.error.message).toContain('已被部署策略关闭')

      // 确认配置未被写入脏数据
      const afterBlockedProfile = await (await runtime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie },
      })).json() as { desiredProfile: { enabledModules: string[] } }
      expect(afterBlockedProfile.desiredProfile.enabledModules).not.toContain('collaboration-canvas')

      // 3. 管理员开启 plugin-write-business-db 后，允许通过 PUT /api/assembly/v1/profile 开启 collaboration-canvas
      await updatePolicy(runtime.app, adminCookie, { pluginWriteBusinessDb: true }, 'batch-b-enable-canvas-policy-1')

      const allowedEnableResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ enabledModules: nextWithCanvas }),
      })
      expect(allowedEnableResp.status).toBe(200)
      const allowedBody = await allowedEnableResp.json() as {
        profile: { enabledModules: string[]; deploymentPolicy?: { pluginWriteBusinessDb: boolean } }
      }
      expect(allowedBody.profile.enabledModules).toContain('collaboration-canvas')
      expect(allowedBody.profile.deploymentPolicy?.pluginWriteBusinessDb).toBe(true)
    } finally {
      await runtime.close()
    }
  })

  it('守卫出口 1（画布写出业务库）与出口 2（画布本机导出，含按岗位白名单）', async () => {
    const dir = makeTempDir('clinmesh-batch-b-canvas-')
    const canvasWorkspaceDir = join(dir, 'canvas-workspace')
    const trustedArtifactRoot = join(canvasWorkspaceDir, 'art-policy-test')
    mkdirSync(trustedArtifactRoot, { recursive: true })
    const fakeDaemon = await startFakeDaemon()
    fakeDaemons.push(fakeDaemon)

    const runtime = await createClinMeshRuntime({
      ...TEST_AUTH_DEFAULTS,
      databasePath: ':memory:',
      enabledModules: ['collaboration-canvas'],
      openArtifact: {
        enabled: false,
        autoStart: false,
        home: fakeDaemon.home,
        workspaceDir: canvasWorkspaceDir,
      },
      deploymentPolicy: {
        ...createDefaultDeploymentPolicy('sandbox', { isDevelopmentMode: true }),
        pluginWriteBusinessDb: false,
        localFileExport: false,
        localFileExportAllowedRoles: [],
      },
      dataGovernance: {
        runtimeDataDir: dir,
      },
    })

    try {
      const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
      const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local')
      const cashierCookie = await signIn(runtime.app, 'cashier@demo.clinmesh.local')

      // 能力矩阵确认 collaboration-canvas 已启用且两项策略均为 false
      const cap = capabilityMatrixResponseSchema.parse(
        await (await runtime.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: doctorCookie },
        })).json(),
      )
      expect(cap.plugins.find(p => p.moduleId === 'collaboration-canvas')?.enabled).toBe(true)
      expect(cap.deploymentPolicy.find(p => p.item === 'plugin-write-business-db')?.allowed).toBe(false)
      expect(cap.deploymentPolicy.find(p => p.item === 'local-file-export')?.allowed).toBe(false)

      // ── 出口 1：plugin-write-business-db 关闭时拦截画布所有写库/开启调用点 ──
      const enableConfigBlocked = await runtime.app.request('/api/open-artifact/config', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ enabled: true }),
      })
      expect(enableConfigBlocked.status).toBe(403)
      const enableConfigBlockedBody = await enableConfigBlocked.json() as {
        error: { code: string; details?: { policyKey?: string } }
      }
      expect(enableConfigBlockedBody.error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect(enableConfigBlockedBody.error.details?.policyKey).toBe('plugin-write-business-db')

      const startDaemonBlocked = await runtime.app.request('/api/open-artifact/daemon/start', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: 'http://localhost' },
      })
      expect(startDaemonBlocked.status).toBe(403)
      expect((await startDaemonBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      const restartDaemonBlocked = await runtime.app.request('/api/open-artifact/daemon/restart', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: 'http://localhost' },
      })
      expect(restartDaemonBlocked.status).toBe(403)
      expect((await restartDaemonBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      const patchMetaBlocked = await runtime.app.request('/api/open-artifact/artifacts/art-policy-test', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ title: '禁止写入标题' }),
      })
      expect(patchMetaBlocked.status).toBe(403)
      expect((await patchMetaBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      const deleteBlocked = await runtime.app.request('/api/open-artifact/artifacts/art-policy-test', {
        method: 'DELETE',
        headers: { cookie: doctorCookie, origin: 'http://localhost' },
      })
      expect(deleteBlocked.status).toBe(403)
      expect((await deleteBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      expect(runtime.openArtifact).toBeDefined()
      const owner = { actorId: 'actor-doc', sessionId: 'sess-canvas-policy', roleCode: 'outpatient-doctor' }
      runtime.openArtifact!.registerTrustedRootForTest?.(trustedArtifactRoot, owner)

      await expect(
        runtime.openArtifact!.writeArtifactFile(join(trustedArtifactRoot, 'slide.html'), '<h1>blocked</h1>', owner),
      ).rejects.toMatchObject({
        name: 'DeploymentPolicyError',
        code: DEPLOYMENT_POLICY_ERROR_CODE,
        policyKey: 'plugin-write-business-db',
        status: 403,
      })

      // ── 出口 2：local-file-export 关闭时拦截画布打开/缩略图导出 ──
      const openBlocked = await runtime.app.request('/api/open-artifact/artifacts/art-policy-test/open', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin: 'http://localhost' },
      })
      expect(openBlocked.status).toBe(403)
      const openBlockedBody = await openBlocked.json() as {
        error: { code: string; details?: { policyKey?: string; roleCode?: string } }
      }
      expect(openBlockedBody.error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect(openBlockedBody.error.details?.policyKey).toBe('local-file-export')
      expect(openBlockedBody.error.details?.roleCode).toBe('outpatient-doctor')

      const thumbBlocked = await runtime.app.request('/api/open-artifact/artifacts/art-policy-test/thumbnail', {
        headers: { cookie: doctorCookie },
      })
      expect(thumbBlocked.status).toBe(403)
      expect((await thumbBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // ── 放行出口 1（plugin-write-business-db）并为门诊医生按岗位开放出口 2 ──
      await updatePolicy(
        runtime.app,
        adminCookie,
        {
          pluginWriteBusinessDb: true,
          localFileExport: false,
          localFileExportAllowedRoles: ['outpatient-doctor'],
        },
        'batch-b-canvas-allow-write-and-doctor-export',
      )

      // 出口 1 放行：开启画布配置与写入受信任画布文件成功
      const enableConfigAllowed = await runtime.app.request('/api/open-artifact/config', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ enabled: true }),
      })
      expect(enableConfigAllowed.status).toBe(200)
      expect((await enableConfigAllowed.json() as { config: { enabled: boolean } }).config.enabled).toBe(true)

      const written = await runtime.openArtifact!.writeArtifactFile(
        join(trustedArtifactRoot, 'slide.html'),
        '<h1>allowed</h1>',
        owner,
      )
      expect(written.bytes).toBeGreaterThan(0)

      // 出口 2 按岗位白名单：收费员仍被 403 DEPLOYMENT_POLICY_DISABLED 拦截；门诊医生越过策略守卫进入产物校验（返回 404 未找到而非 403 策略拦截）
      const cashierOpenBlocked = await runtime.app.request('/api/open-artifact/artifacts/art-policy-test/open', {
        method: 'POST',
        headers: { cookie: cashierCookie, origin: 'http://localhost' },
      })
      expect(cashierOpenBlocked.status).toBe(403)
      expect((await cashierOpenBlocked.json() as { error: { code: string; details?: { roleCode?: string } } }).error).toMatchObject({
        code: DEPLOYMENT_POLICY_ERROR_CODE,
        details: { policyKey: 'local-file-export', roleCode: 'cashier' },
      })

      const doctorOpenPassedPolicy = await runtime.app.request('/api/open-artifact/artifacts/art-policy-test/open', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin: 'http://localhost' },
      })
      expect(doctorOpenPassedPolicy.status).toBe(404)
      expect((await doctorOpenPassedPolicy.json() as { error: { code: string } }).error.code).toBe('OPEN_ARTIFACT_NOT_FOUND')

      const doctorThumbPassedPolicy = await runtime.app.request('/api/open-artifact/artifacts/art-policy-test/thumbnail', {
        headers: { cookie: doctorCookie },
      })
      expect(doctorThumbPassedPolicy.status).toBe(404)

      // 能力矩阵按岗位精确回显 local-file-export
      const doctorCap = capabilityMatrixResponseSchema.parse(
        await (await runtime.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: doctorCookie },
        })).json(),
      )
      const cashierCap = capabilityMatrixResponseSchema.parse(
        await (await runtime.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: cashierCookie },
        })).json(),
      )
      expect(doctorCap.deploymentPolicy.find(p => p.item === 'local-file-export')?.allowed).toBe(true)
      expect(cashierCap.deploymentPolicy.find(p => p.item === 'local-file-export')?.allowed).toBe(false)

      // 再次关闭 plugin-write-business-db 时，isEnabledForSession 立即变为 false
      await updatePolicy(runtime.app, adminCookie, { pluginWriteBusinessDb: false }, 'batch-b-canvas-reclose-write')
      expect(runtime.openArtifact!.isEnabledForSession({ presentationEnabled: true })).toBe(false)
    } finally {
      await runtime.close()
    }
  })

  it('守卫出口 3（远端分发推送与拉取）：关闭时 push/pull 返回 403 DEPLOYMENT_POLICY_DISABLED，开启后完成推送与拉取闭环', async () => {
    const dir = makeTempDir('clinmesh-batch-b-remote-')
    const localRemoteRoot = join(dir, 'local-remote-repo')
    mkdirSync(localRemoteRoot, { recursive: true })

    const runtime = await createClinMeshRuntime({
      ...TEST_AUTH_DEFAULTS,
      databasePath: ':memory:',
      enabledModules: ['remote-distribution', 'lakehouse'],
      deploymentPolicy: {
        ...createDefaultDeploymentPolicy('sandbox', { isDevelopmentMode: true }),
        remoteDistribution: false,
      },
      dataGovernance: {
        runtimeDataDir: dir,
        allowedLocalRemoteRoots: [localRemoteRoot],
      },
    })

    try {
      const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')

      // 能力矩阵确认 remote-distribution 和 lakehouse 插件均启用，且 remote-distribution 策略为 false
      const cap = capabilityMatrixResponseSchema.parse(
        await (await runtime.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: adminCookie },
        })).json(),
      )
      expect(cap.plugins).toHaveLength(9)
      expect(cap.plugins.find(p => p.moduleId === 'remote-distribution')?.enabled).toBe(true)
      expect(cap.plugins.find(p => p.moduleId === 'lakehouse')?.enabled).toBe(true)
      expect(cap.deploymentPolicy.find(p => p.item === 'remote-distribution')?.allowed).toBe(false)

      // 登记本地远端仓库（配置元数据不受推送/拉取阻断）
      const createRemoteResp = await runtime.app.request('/api/data/v1/remotes', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          remote: {
            id: 'local-policy-remote',
            label: '本地测试远端仓',
            kind: 'local',
            visibility: 'private',
            rootDir: localRemoteRoot,
          },
        }),
      })
      expect(createRemoteResp.status).toBe(201)

      // 获取当前内置医院配置包版本
      const activePack = runtime.hospitalCatalog.getActivePack()

      // 1. 策略关闭时，push 和 pull 均返回 403 DEPLOYMENT_POLICY_DISABLED
      const blockedPushResp = await runtime.app.request('/api/data/v1/remotes/local-policy-remote/push', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          packId: activePack.packId,
          version: activePack.version,
        }),
      })
      expect(blockedPushResp.status).toBe(403)
      const blockedPushBody = await blockedPushResp.json() as {
        error: { code: string; message: string; details?: { policyKey?: string } }
      }
      expect(blockedPushBody.error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect(blockedPushBody.error.details?.policyKey).toBe('remote-distribution')
      expect(blockedPushBody.error.message).toContain('已被部署策略关闭')

      const blockedPullResp = await runtime.app.request('/api/data/v1/remotes/local-policy-remote/pull', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          packId: activePack.packId,
          version: activePack.version,
        }),
      })
      expect(blockedPullResp.status).toBe(403)
      const blockedPullBody = await blockedPullResp.json() as {
        error: { code: string; details?: { policyKey?: string } }
      }
      expect(blockedPullBody.error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect(blockedPullBody.error.details?.policyKey).toBe('remote-distribution')

      // 2. 管理员开启 remoteDistribution 后，push 与 pull 均成功完成闭环
      await updatePolicy(runtime.app, adminCookie, { remoteDistribution: true }, 'batch-b-enable-remote-dist-1')

      const allowedPushResp = await runtime.app.request('/api/data/v1/remotes/local-policy-remote/push', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          packId: activePack.packId,
          version: activePack.version,
        }),
      })
      expect(allowedPushResp.status).toBe(200)
      const pushed = await allowedPushResp.json() as { remoteId: string; packId: string; version: string }
      expect(pushed).toMatchObject({
        remoteId: 'local-policy-remote',
        packId: activePack.packId,
        version: activePack.version,
      })

      const allowedPullResp = await runtime.app.request('/api/data/v1/remotes/local-policy-remote/pull', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          packId: activePack.packId,
          version: activePack.version,
        }),
      })
      expect(allowedPullResp.status).toBe(200)
      const pulled = await allowedPullResp.json() as { packId: string; version: string; registered: boolean }
      expect(pulled.packId).toBe(activePack.packId)
      expect(pulled.version).toBe(activePack.version)

      // 3. 管理员再次关闭 remoteDistribution 后，服务层与 HTTP 层均立即恢复 403 阻断
      await updatePolicy(runtime.app, adminCookie, { remoteDistribution: false }, 'batch-b-disable-remote-dist-2')
      expect(runtime.remoteDistribution).toBeDefined()
      await expect(
        runtime.remoteDistribution!.pushPack('local-policy-remote', {
          packId: activePack.packId,
          version: activePack.version,
        }),
      ).rejects.toBeInstanceOf(DeploymentPolicyError)
    } finally {
      await runtime.close()
    }

    // 4. 重启后仍严格保留已持久化的 deploymentPolicy（验证 ModuleHost.boot 不覆盖清零策略）
    const rebooted = await createClinMeshRuntime({
      ...TEST_AUTH_DEFAULTS,
      databasePath: ':memory:',
      enabledModules: ['remote-distribution'],
      dataGovernance: {
        runtimeDataDir: dir,
        allowedLocalRemoteRoots: [localRemoteRoot],
      },
    })
    try {
      const adminCookie = await signIn(rebooted.app, 'admin@demo.clinmesh.local')
      const rebootedCap = capabilityMatrixResponseSchema.parse(
        await (await rebooted.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: adminCookie },
        })).json(),
      )
      expect(rebootedCap.deploymentPolicy.find(item => item.item === 'remote-distribution')?.allowed).toBe(false)
    } finally {
      await rebooted.close()
    }
  })

  it('画布唤醒轮次透传 meta.actorId 解析服务端加密 BYOK 凭据（首轮与 server 模式续轮均生效）', async () => {
    const dir = makeTempDir('clinmesh-batch-b-canvas-wake-byok-')
    const encryptedApiKey = 'sk-canvas-wake-encrypted-887766'
    const capturedAuthHeaders: string[] = []
    const originalFetch = globalThis.fetch

    const canvasWorkspaceDir = join(dir, 'canvas-workspace')
    mkdirSync(canvasWorkspaceDir, { recursive: true })
    const runtime = await createClinMeshRuntime({
      ...TEST_AUTH_DEFAULTS,
      databasePath: ':memory:',
      enabledModules: ['collaboration-canvas'],
      openArtifact: {
        enabled: true,
        autoStart: false,
        workspaceDir: canvasWorkspaceDir,
      },
      deploymentPolicy: {
        ...createDefaultDeploymentPolicy('sandbox', { isDevelopmentMode: true }),
        pluginWriteBusinessDb: true,
        byokModelKeys: true,
        externalLlm: true,
      },
      dataGovernance: { runtimeDataDir: dir },
    })

    try {
      const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local')

      // 1. 医生保存服务端加密 BYOK 凭据（无服务端默认 AI 配置）
      const saveCredResp = await runtime.app.request('/api/settings/v1/credentials/llm', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          provider: 'openai-compatible',
          apiKey: encryptedApiKey,
          baseUrl: 'https://llm.wake-regression.invalid/v1',
        }),
      })
      expect(saveCredResp.status).toBe(200)

      // 2. 创建支持协作画布的临床助手会话（presentationEnabled: true）
      const createSessionResp = await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          title: '画布唤醒 BYOK 回归',
          presentationEnabled: true,
        }),
      })
      expect(createSessionResp.status).toBe(201)
      const createdSession = await createSessionResp.json() as { session: { sessionId: string } }
      const wakeSessionId = createdSession.session.sessionId
      expect(wakeSessionId).toBeTruthy()

      // 3. 拦截发往加密 BYOK 端点的 SSE 补全请求，记录 Authorization 请求头
      const makeSseResponse = (replyText: string) => {
        const chunk1 = JSON.stringify({
          id: 'chatcmpl-wake-1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'gpt-4.1-mini',
          choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
        })
        const chunk2 = JSON.stringify({
          id: 'chatcmpl-wake-1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'gpt-4.1-mini',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        })
        return new Response(`data: ${chunk1}\n\ndata: ${chunk2}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.startsWith('https://llm.wake-regression.invalid/')) {
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
          const auth = headers.get('authorization') ?? ''
          capturedAuthHeaders.push(auth)
          return makeSseResponse('已通过服务端加密凭据响应画布唤醒。')
        }
        return originalFetch(input, init)
      }) as typeof fetch

      const waitForSessionIdle = async (expectedMinMessages: number) => {
        const deadline = Date.now() + 8_000
        while (Date.now() < deadline) {
          const detailResp = await runtime.app.request(`/api/agents/sessions/${wakeSessionId}`, {
            headers: { cookie: doctorCookie },
          })
          const detail = await detailResp.json() as {
            isRunning: boolean
            messages: Array<{ role: string }>
          }
          if (!detail.isRunning && detail.messages.length >= expectedMinMessages) {
            return detail
          }
          await new Promise(resolve => setTimeout(resolve, 40))
        }
        throw new Error('Timed out waiting for open-artifact wake turn to settle')
      }

      const wakePayload = (text: string) => ({
        session: wakeSessionId,
        workspace: dir,
        artifact: 'open-artifact://artifact/art-wake-byok',
        artifactId: 'art-wake-byok',
        text,
        source: {
          kind: 'open-artifact' as const,
          artifactId: 'art-wake-byok',
          url: 'open-artifact://artifact/art-wake-byok',
          title: '随访协作画布',
          root: dir,
          viewUrl: 'http://127.0.0.1/a/art-wake-byok',
          threads: [],
          requests: [],
          summary: 'owner comment',
          reason: 'comment' as const,
          from: { kind: 'owner' as const },
        },
      })

      // 4. 首次画布唤醒（lastModel === undefined 分支）必须透传 actorId 并取回加密凭据
      const firstWake = await runtime.agentSessions.handleOpenArtifactWake(wakePayload('请根据最新检验更新画布结论'))
      expect(firstWake).toBe('resumed')
      await waitForSessionIdle(2)
      expect(capturedAuthHeaders).toEqual([`Bearer ${encryptedApiKey}`])

      // 5. 先用服务端加密 BYOK 走一轮普通消息（将 lastModel 缓存为 mode: 'server'），再次触发画布唤醒
      const normalTurnResp = await runtime.app.request(`/api/agents/sessions/${wakeSessionId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
          'x-clinmesh-llm-provider': 'openai-compatible',
          'x-clinmesh-llm-model-id': 'gpt-4.1-mini',
        },
        body: JSON.stringify({ content: '补充记录血压趋势' }),
      })
      expect(normalTurnResp.status).toBe(202)
      await waitForSessionIdle(4)
      expect(capturedAuthHeaders).toHaveLength(2)

      // 6. 二次画布唤醒（lastModel.mode === 'server' 分支）同样必须透传 actorId 取回加密凭据
      const secondWake = await runtime.agentSessions.handleOpenArtifactWake(wakePayload('请把血压趋势同步至画布摘要'))
      expect(secondWake).toBe('resumed')
      await waitForSessionIdle(6)
      expect(capturedAuthHeaders).toEqual([
        `Bearer ${encryptedApiKey}`,
        `Bearer ${encryptedApiKey}`,
        `Bearer ${encryptedApiKey}`,
      ])
      runtime.database.driver.prepare("UPDATE scenario_run SET status = 'completed' WHERE workspace_id = 'workspace-demo'").run()
      expect(await runtime.agentSessions.handleOpenArtifactWake(wakePayload('记录待确认的画布留言'))).toBe('drafted')
      expect(capturedAuthHeaders).toHaveLength(3)
    } finally {
      globalThis.fetch = originalFetch
      await runtime.close()
    }
  })
})
