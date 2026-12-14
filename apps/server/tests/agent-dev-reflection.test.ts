import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  agentDevReflectionSchema,
  type AgentDevReflection,
} from '@clinmesh/contracts/agent-sessions'
import type { Context } from '@earendil-works/chord/context'
import type { ConversationId, ToolExecutionApi } from '@earendil-works/pi-durable'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ClinMeshDevReflectionsDoc,
  createDevReflectionRuntime,
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
  DEFAULT_MAX_REFLECTION_FILE_BYTES,
  DEFAULT_MAX_REFLECTION_FILES,
  formatDevReflectionMarkdown,
  isDevReflectionDiskWriteAllowed,
  persistDevReflectionToDisk,
  redactDevReflection,
  redactSensitiveDevText,
  resolveDevReflectionDir,
  type StoredDevReflectionsDoc,
} from '../src/modules/agent-runtime/index.ts'

const tempDirs: string[] = []
const originalNodeEnv = process.env.NODE_ENV
const originalDevReflectionFlag = process.env.CLINMESH_DEV_REFLECTION

async function createTempDir(prefix = 'clinmesh-dev-refl-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function restoreEnv(): void {
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV
  } else {
    process.env.NODE_ENV = originalNodeEnv
  }
  if (originalDevReflectionFlag === undefined) {
    delete process.env.CLINMESH_DEV_REFLECTION
  } else {
    process.env.CLINMESH_DEV_REFLECTION = originalDevReflectionFlag
  }
}

function buildSampleReflection(overrides: Partial<AgentDevReflection> = {}): AgentDevReflection {
  return {
    reflectionId: 'refl-abcd123456',
    source: 'watchdog',
    category: 'tool-error',
    title: '病例查询连续出错',
    symptom: '本轮多次调用 doctor_case_get 失败。',
    rootCause: '缺少会话上下文绑定提示。',
    suggestedFix: '补充工具调用示例与默认绑定说明。',
    affectedTools: ['doctor_case_get'],
    telemetry: {
      turnToolCalls: 4,
      turnErrors: 4,
      turnApprovals: 0,
      turnDurationMs: 1_250,
      topErrorCode: 'NOT_FOUND',
    },
    status: 'pending',
    savedPath: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  restoreEnv()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('agent-dev-reflection environment & disk-write boundaries', () => {
  it('enables disk writes by default in development and unset NODE_ENV, and honors CLINMESH_DEV_REFLECTION=0', () => {
    expect(isDevReflectionDiskWriteAllowed({ nodeEnv: 'development', envFlag: '' })).toBe(true)
    expect(isDevReflectionDiskWriteAllowed({ nodeEnv: '', envFlag: '' })).toBe(true)
    expect(isDevReflectionDiskWriteAllowed({ nodeEnv: 'development', envFlag: '0' })).toBe(false)
    expect(isDevReflectionDiskWriteAllowed({ nodeEnv: 'development', envFlag: 'false' })).toBe(false)
    expect(isDevReflectionDiskWriteAllowed({ nodeEnv: 'development', enabledOverride: false })).toBe(false)
  })

  it('disables disk writes by default in production and prevents updateSettings from bypassing disk prohibition', async () => {
    const baseDir = await createTempDir()
    const nonExistentOutputDir = join(baseDir, 'prod-reflections')

    process.env.NODE_ENV = 'production'
    delete process.env.CLINMESH_DEV_REFLECTION

    expect(isDevReflectionDiskWriteAllowed({ outputDir: nonExistentOutputDir })).toBe(false)

    const directResult = await persistDevReflectionToDisk(
      nonExistentOutputDir,
      buildSampleReflection(),
      { roleCode: 'outpatient-doctor', sessionId: 'sess-prod-1' },
    )
    expect(directResult).toBeNull()
    expect(await pathExists(nonExistentOutputDir)).toBe(false)

    const runtime = createDevReflectionRuntime({ outputDir: nonExistentOutputDir })
    expect(runtime.isEnabled()).toBe(false)
    expect(runtime.canPersistToDisk()).toBe(false)
    expect(runtime.getPublicOutputDirLabel()).toBe('disabled')

    // Even if an admin enables reflection recording into SQLite at runtime, production disk writes stay blocked!
    runtime.updateSettings({ enabled: true })
    expect(runtime.isEnabled()).toBe(true)
    expect(runtime.canPersistToDisk()).toBe(false)
    expect(runtime.getPublicOutputDirLabel()).toBe('disabled')

    const runtimeSaveResult = await runtime.persistToDisk(buildSampleReflection(), {
      roleCode: 'outpatient-doctor',
      sessionId: 'sess-prod-1',
    })
    expect(runtimeSaveResult).toBeNull()
    expect(await pathExists(nonExistentOutputDir)).toBe(false)

    // Explicit CLINMESH_DEV_REFLECTION=1 re-enables disk export in production
    process.env.CLINMESH_DEV_REFLECTION = '1'
    const enabledProdRuntime = createDevReflectionRuntime({ outputDir: nonExistentOutputDir })
    expect(enabledProdRuntime.canPersistToDisk()).toBe(true)
    expect(enabledProdRuntime.getPublicOutputDirLabel()).toBe('.dev-reflections')

    const saved = await enabledProdRuntime.persistToDisk(buildSampleReflection(), {
      roleCode: 'outpatient-doctor',
      sessionId: 'sess-prod-2',
    })
    expect(saved).toBeTruthy()
    expect(await pathExists(nonExistentOutputDir)).toBe(true)

    // Toggling off via updateSettings also turns off disk persistence and flips public label to 'disabled'
    enabledProdRuntime.updateSettings({ enabled: false })
    expect(enabledProdRuntime.canPersistToDisk()).toBe(false)
    expect(enabledProdRuntime.getPublicOutputDirLabel()).toBe('disabled')
  })

  it('unconditionally blocks writing to repo root .dev-reflections under NODE_ENV=test while permitting explicit temp dirs', async () => {
    const repoDefaultDir = resolveDevReflectionDir()
    const repoSubDir = join(repoDefaultDir, 'nested-test')
    const tempDir = await createTempDir()

    process.env.NODE_ENV = 'test'
    delete process.env.CLINMESH_DEV_REFLECTION

    // Repo root .dev-reflections is ALWAYS forbidden in NODE_ENV=test even with enabledOverride + envFlag!
    expect(isDevReflectionDiskWriteAllowed({ outputDir: repoDefaultDir })).toBe(false)
    expect(isDevReflectionDiskWriteAllowed({ outputDir: repoDefaultDir, enabledOverride: true, envFlag: '1' })).toBe(false)
    expect(isDevReflectionDiskWriteAllowed({ outputDir: repoSubDir, enabledOverride: true, envFlag: '1' })).toBe(false)

    const blockedRepoWrite = await persistDevReflectionToDisk(
      repoDefaultDir,
      buildSampleReflection(),
      { roleCode: 'outpatient-doctor', sessionId: 'sess-test-repo' },
      { enabledOverride: true, nodeEnv: 'test', envFlag: '1' },
    )
    expect(blockedRepoWrite).toBeNull()

    // Explicit temp dir requires opt-in (enabledOverride: true or CLINMESH_DEV_REFLECTION=1) under NODE_ENV=test
    expect(isDevReflectionDiskWriteAllowed({ outputDir: tempDir, nodeEnv: 'test', envFlag: '' })).toBe(false)
    expect(isDevReflectionDiskWriteAllowed({ outputDir: tempDir, nodeEnv: 'test', enabledOverride: true })).toBe(true)
    expect(isDevReflectionDiskWriteAllowed({ outputDir: tempDir, nodeEnv: 'test', envFlag: '1' })).toBe(true)

    const savedPath = await persistDevReflectionToDisk(
      tempDir,
      buildSampleReflection(),
      { roleCode: 'outpatient-doctor', sessionId: 'sess-test-temp' },
      { enabledOverride: true, nodeEnv: 'test' },
    )
    expect(savedPath).toBeTruthy()
    expect(savedPath).not.toContain(tempDir)
    expect(isAbsolute(savedPath!)).toBe(false)
    const files = await readdir(tempDir)
    expect(files.some(name => name.endsWith('.md'))).toBe(true)
    expect(files).toContain('index.jsonl')
  })

  it('never leaks host absolute paths through getPublicOutputDirLabel', async () => {
    const tempDir = await createTempDir()
    process.env.NODE_ENV = 'test'

    const defaultRuntime = createDevReflectionRuntime()
    expect(defaultRuntime.getPublicOutputDirLabel()).toBe('disabled')
    expect(defaultRuntime.getPublicOutputDirLabel().length).toBeGreaterThan(0)
    expect(defaultRuntime.getPublicOutputDirLabel()).not.toMatch(/^[A-Za-z]:[\\/]/)
    expect(defaultRuntime.getPublicOutputDirLabel().startsWith('/')).toBe(false)

    const enabledRuntime = createDevReflectionRuntime({ enabled: true, outputDir: tempDir })
    expect(enabledRuntime.getPublicOutputDirLabel()).toBe('.dev-reflections')
    expect(enabledRuntime.getPublicOutputDirLabel()).not.toContain(tempDir)
    expect(enabledRuntime.getPublicOutputDirLabel()).not.toMatch(/^[A-Za-z]:[\\/]/)
    expect(enabledRuntime.getPublicOutputDirLabel().startsWith('/')).toBe(false)
  })
})

describe('agent-dev-reflection full-pipeline redaction', () => {
  const SECRET_VALUES = [
    'secretCookieSession987654',
    'setCookieSecretValue555',
    'headerBearerSecret123456',
    'dXNlcjpwYXNzMTIzNDU=',
    'cHJveHk6c2VjcmV0OTk=',
    'standaloneBearerSecret998877',
    'c3RhbmRhbG9uZTpwYXNzOTk=',
    'llmHeaderSecretValue111',
    'voiceHeaderSecretValue222',
    'xApiKeySecretValue333',
    'xAuthTokenSecretValue444',
    'dashscopeHeaderSecret555',
    'xAccessTokenSecretValue666',
    'xSessionTokenSecretValue777',
    'jsonApiKeySecret123',
    'jsonTokenSecret456',
    'jsonPasswordSecret789',
    'jsonSecretValue000',
    'kvApiKeySecret111',
    'kvSessionTokenSecret222',
    'kvPasswordSecret333',
    'kvColonSecret444',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsInJvbGUiOiJhZG1pbiJ9.sig_1234567890abcdef',
    'sk-live1234567890abcdef',
    'sk-ant-api03-abcdef12345678',
    'sk-proj-abcdef12345678',
    'pk-test-9876543210',
    'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe',
    'ghp_1234567890abcdefghij1234567890abcdef',
    'github_pat_11AAAAAA0123456789_abcdefghijklmnop',
    'AKIAIOSFODNN7EXAMPLE',
    'ASIA1234567890ABCDEF',
    'xoxb-1234567890-abcdef123456',
  ] as const

  const TAINTED_BLOCK = [
    'Cookie: a=1; better-auth.session_token=secretCookieSession987654; theme=dark',
    'Set-Cookie: better-auth.session_token=setCookieSecretValue555; HttpOnly; Secure; Path=/',
    'Authorization: Bearer headerBearerSecret123456',
    'Authorization: Basic dXNlcjpwYXNzMTIzNDU=',
    'Proxy-Authorization: Basic cHJveHk6c2VjcmV0OTk=',
    'Fallback Bearer standaloneBearerSecret998877 and Basic c3RhbmRhbG9uZTpwYXNzOTk=',
    'x-clinmesh-llm-api-key: llmHeaderSecretValue111',
    'x-clinmesh-voice-api-key: voiceHeaderSecretValue222',
    'x-api-key: xApiKeySecretValue333',
    'x-auth-token: xAuthTokenSecretValue444',
    'x-dashscope-api-key: dashscopeHeaderSecret555',
    'x-access-token: xAccessTokenSecretValue666',
    'x-session-token: xSessionTokenSecretValue777',
    '{"apiKey":"jsonApiKeySecret123","token":"jsonTokenSecret456","password":"jsonPasswordSecret789","secret":"jsonSecretValue000","ok":true}',
    'query api_key=kvApiKeySecret111&session_token=kvSessionTokenSecret222 password=kvPasswordSecret333 secret: kvColonSecret444',
    'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsInJvbGUiOiJhZG1pbiJ9.sig_1234567890abcdef',
    'keys sk-live1234567890abcdef sk-ant-api03-abcdef12345678 sk-proj-abcdef12345678 pk-test-9876543210',
    'cloud AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe ghp_1234567890abcdefghij1234567890abcdef github_pat_11AAAAAA0123456789_abcdefghijklmnop AKIAIOSFODNN7EXAMPLE ASIA1234567890ABCDEF xoxb-1234567890-abcdef123456',
    'Content-Type: application/json',
    'token validation failed in password reset flow',
  ].join('\n')

  it('redacts every secret class cleanly while preserving normal prose and idempotency', () => {
    const redacted = redactSensitiveDevText(TAINTED_BLOCK)
    for (const secret of SECRET_VALUES) {
      expect(redacted).not.toContain(secret)
    }
    expect(redacted).toContain('Cookie: [REDACTED]')
    expect(redacted).toContain('Set-Cookie: [REDACTED]')
    expect(redacted).toContain('Authorization: [REDACTED]')
    expect(redacted).toContain('Proxy-Authorization: [REDACTED]')
    expect(redacted).toContain('x-clinmesh-llm-api-key: [REDACTED]')
    expect(redacted).toContain('x-clinmesh-voice-api-key: [REDACTED]')
    expect(redacted).toContain('x-api-key: [REDACTED]')
    expect(redacted).toContain('x-auth-token: [REDACTED]')
    expect(redacted).toContain('x-dashscope-api-key: [REDACTED]')
    expect(redacted).toContain('x-access-token: [REDACTED]')
    expect(redacted).toContain('x-session-token: [REDACTED]')
    expect(redacted).toContain('"apiKey": "[REDACTED]"')
    expect(redacted).toContain('"token": "[REDACTED]"')
    expect(redacted).toContain('"password": "[REDACTED]"')
    expect(redacted).toContain('"secret": "[REDACTED]"')
    expect(redacted).toContain('"ok":true')
    expect(redacted).toContain('[REDACTED_JWT]')
    expect(redacted).toContain('[REDACTED_CREDENTIAL]')
    expect(redacted).toContain('Content-Type: application/json')
    expect(redacted).toContain('token validation failed in password reset flow')

    // Idempotent under repeated passes
    expect(redactSensitiveDevText(redacted)).toBe(redacted)
  })

  it('redacts Markdown output and index.jsonl including title, affectedTools, and telemetry.topErrorCode', async () => {
    const tempDir = await createTempDir()
    const taintedReflection = buildSampleReflection({
      title: '认证失败 Cookie: a=1; better-auth.session_token=secretCookieSession987654; theme=dark',
      symptom: TAINTED_BLOCK,
      rootCause: '头部泄露 x-clinmesh-llm-api-key: llmHeaderSecretValue111',
      suggestedFix: '移除 {"apiKey":"jsonApiKeySecret123","secret":"jsonSecretValue000"} 日志打印',
      affectedTools: [
        'doctor_case_get?api_key=kvApiKeySecret111',
        'voice_stt x-clinmesh-voice-api-key: voiceHeaderSecretValue222',
      ],
      telemetry: {
        turnToolCalls: 4,
        turnErrors: 4,
        turnApprovals: 0,
        turnDurationMs: 2_400,
        topErrorCode: 'ERR_AKIAIOSFODNN7EXAMPLE Bearer standaloneBearerSecret998877',
      },
    })

    const markdown = formatDevReflectionMarkdown(taintedReflection, {
      roleCode: 'outpatient-doctor',
      sessionId: 'sess-redact-1',
    })
    for (const secret of SECRET_VALUES) {
      expect(markdown).not.toContain(secret)
    }

    const sanitizedObj = redactDevReflection(taintedReflection)
    expect(sanitizedObj.affectedTools.join(' ')).not.toContain('kvApiKeySecret111')
    expect(sanitizedObj.affectedTools.join(' ')).not.toContain('voiceHeaderSecretValue222')
    expect(sanitizedObj.telemetry.topErrorCode).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(sanitizedObj.telemetry.topErrorCode).not.toContain('standaloneBearerSecret998877')

    const savedName = await persistDevReflectionToDisk(
      tempDir,
      taintedReflection,
      { roleCode: 'outpatient-doctor', sessionId: 'sess-redact-1' },
      { enabledOverride: true, nodeEnv: 'test' },
    )
    expect(savedName).toBeTruthy()

    const mdContent = await readFile(join(tempDir, savedName!), 'utf8')
    const indexContent = await readFile(join(tempDir, 'index.jsonl'), 'utf8')
    for (const secret of SECRET_VALUES) {
      expect(mdContent).not.toContain(secret)
      expect(indexContent).not.toContain(secret)
    }

    const indexEntry = JSON.parse(indexContent.trim()) as {
      title: string
      affectedTools: string[]
      telemetry: { topErrorCode: string | null }
    }
    expect(indexEntry.title).toContain('Cookie: [REDACTED]')
    expect(indexEntry.affectedTools.join(' ')).toContain('[REDACTED]')
    expect(indexEntry.telemetry.topErrorCode).toContain('[REDACTED_CREDENTIAL]')
  })

  it('redacts dev_reflect_friction SQLite commits across text, affectedTools, and telemetry.topErrorCode', async () => {
    const runtime = createDevReflectionRuntime({ enabled: true, consecutiveErrorThreshold: 2 })
    const conversationId = 701
    runtime.startTurn(conversationId)
    runtime.recordToolOutcome(
      conversationId,
      'doctor_case_get?api_key=kvApiKeySecret111',
      false,
      '{"code":"AKIAIOSFODNN7EXAMPLE"}',
    )

    const storedDoc: StoredDevReflectionsDoc = { items: [] }
    const fakeApi = {
      conversationId: conversationId as ConversationId,
      now: () => Date.parse('2026-12-01T12:00:00.000Z'),
      commit: async <T>(change: (tx: { doc: (docDef: typeof ClinMeshDevReflectionsDoc, id: number) => Promise<StoredDevReflectionsDoc> }) => T | Promise<T>) => {
        return change({
          doc: async (docDef) => {
            expect(docDef).toBe(ClinMeshDevReflectionsDoc)
            return storedDoc
          },
        })
      },
    } as unknown as ToolExecutionApi

    const devReflectTool = runtime.tools[0]
    expect(devReflectTool?.name).toBe('dev_reflect_friction')

    await devReflectTool!.execute(
      {
        category: 'tool-error',
        title: '鉴权失败 Cookie: a=1; better-auth.session_token=secretCookieSession987654; theme=dark',
        symptom: '请求携带 Authorization: Bearer headerBearerSecret123456 与 {"password":"jsonPasswordSecret789"} 失败',
        rootCause: '头部含 x-dashscope-api-key: dashscopeHeaderSecret555 及 JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsInJvbGUiOiJhZG1pbiJ9.sig_1234567890abcdef',
        suggestedFix: '移除 ghp_1234567890abcdefghij1234567890abcdef 与 sk-ant-api03-abcdef12345678 日志输出',
        affectedTools: [
          'custom_tool x-clinmesh-llm-api-key: llmHeaderSecretValue111',
          'auth_helper Cookie: a=1; better-auth.session_token=secretCookieSession987654',
        ],
      },
      fakeApi,
      {} as Context,
    )

    expect(storedDoc.items).toHaveLength(1)
    const committed = agentDevReflectionSchema.parse(storedDoc.items[0])
    const serialized = JSON.stringify(committed)
    for (const secret of SECRET_VALUES) {
      expect(serialized).not.toContain(secret)
    }
    expect(committed.telemetry.topErrorCode).toBe('[REDACTED_CREDENTIAL]')
    expect(committed.affectedTools.join(' ')).toContain('[REDACTED]')
  })

  it('redacts buildFallbackWatchdogReflection outputs including affectedTools and topErrorCode', () => {
    const runtime = createDevReflectionRuntime({
      enabled: true,
      consecutiveErrorThreshold: 2,
      cooldownMinutes: 0,
    })
    const conversationId = 702
    runtime.startTurn(conversationId)
    const taintedToolName = 'doctor_case_get Cookie: a=1; better-auth.session_token=secretCookieSession987654'
    const hint1 = runtime.recordToolOutcome(conversationId, taintedToolName, false, '{"code":"AKIAIOSFODNN7EXAMPLE"}')
    expect(hint1).toBeNull()
    const hint2 = runtime.recordToolOutcome(conversationId, taintedToolName, false, '{"code":"AKIAIOSFODNN7EXAMPLE"}')
    expect(hint2).toContain('[DEV-WATCHDOG]')
    expect(hint2).not.toContain('secretCookieSession987654')
    expect(hint2).not.toContain('AKIAIOSFODNN7EXAMPLE')

    const fallback = runtime.buildFallbackWatchdogReflection(conversationId)
    expect(fallback).not.toBeNull()
    const parsed = agentDevReflectionSchema.parse(fallback)
    const serialized = JSON.stringify(parsed)
    expect(serialized).not.toContain('secretCookieSession987654')
    expect(serialized).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(parsed.telemetry.topErrorCode).toBe('[REDACTED_CREDENTIAL]')
    expect(parsed.affectedTools[0]).toContain('Cookie: [REDACTED]')
  })
})

describe('agent-dev-reflection path safety, symlink containment & disk quotas', () => {
  it('neutralizes path traversal in createdAt and reflectionId', async () => {
    const outerDir = await createTempDir('clinmesh-dev-refl-traversal-')
    const targetDir = join(outerDir, 'nested')

    const savedName = await persistDevReflectionToDisk(
      targetDir,
      buildSampleReflection({
        createdAt: '../../escape',
        reflectionId: '../../../etc/passwd',
      }),
      { roleCode: 'outpatient-doctor', sessionId: 'sess-traversal' },
      { enabledOverride: true, nodeEnv: 'test' },
    )

    expect(savedName).toBeTruthy()
    expect(savedName).toMatch(/^\d{4}-\d{2}-\d{2}-tool-error-[a-zA-Z0-9-]+\.md$/)

    const outerEntries = await readdir(outerDir)
    expect(outerEntries).toEqual(['nested'])
    const nestedEntries = await readdir(targetDir)
    expect(nestedEntries).toContain(savedName!)
    expect(nestedEntries).toContain('index.jsonl')
  })

  it('rejects symlink targets pointing outside the reflection directory', async () => {
    const outerDir = await createTempDir('clinmesh-dev-refl-symlink-')
    const outsideDir = join(outerDir, 'outside')
    const outsideFile = join(outerDir, 'outside-secret.txt')
    const symlinkDirPath = join(outerDir, 'linked-dir')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(outsideFile, 'DO_NOT_OVERWRITE', 'utf8')
    await symlink(
      outsideDir,
      symlinkDirPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    // 1. Symlinked outputDir itself is rejected
    await expect(
      persistDevReflectionToDisk(
        symlinkDirPath,
        buildSampleReflection(),
        { roleCode: 'outpatient-doctor', sessionId: 'sess-sym-dir' },
        { enabledOverride: true, nodeEnv: 'test' },
      ),
    ).rejects.toThrow(/symbolic link/i)

    // 2. Symlinked index.jsonl and .md target files inside a real outputDir are rejected
    const targetDir = join(outerDir, 'real-dir')
    await persistDevReflectionToDisk(
      targetDir,
      buildSampleReflection({ reflectionId: 'refl-seed1' }),
      { roleCode: 'outpatient-doctor', sessionId: 'sess-sym-seed' },
      { enabledOverride: true, nodeEnv: 'test' },
    )
    await rm(join(targetDir, 'index.jsonl'))

    const createTargetSymlink = async (linkPath: string): Promise<void> => {
      try {
        await symlink(outsideFile, linkPath, 'file')
      } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM') {
          await symlink(outsideDir, linkPath, 'junction')
          return
        }
        throw error
      }
    }

    await createTargetSymlink(join(targetDir, 'index.jsonl'))
    await expect(
      persistDevReflectionToDisk(
        targetDir,
        buildSampleReflection({ reflectionId: 'refl-symidx1' }),
        { roleCode: 'outpatient-doctor', sessionId: 'sess-sym-idx' },
        { enabledOverride: true, nodeEnv: 'test' },
      ),
    ).rejects.toThrow(/symbolic link/i)
    expect(await readFile(outsideFile, 'utf8')).toBe('DO_NOT_OVERWRITE')

    // Ensure no orphan .md file was written when index.jsonl was rejected!
    const afterIdxReject = await readdir(targetDir)
    expect(afterIdxReject.some(name => name.includes('symidx1'))).toBe(false)

    // 3. Symlinked .md target file is rejected
    await rm(join(targetDir, 'index.jsonl'))
    const mdTargetName = '2026-12-01-tool-error-symmd12345.md'
    await createTargetSymlink(join(targetDir, mdTargetName))
    await expect(
      persistDevReflectionToDisk(
        targetDir,
        buildSampleReflection({
          createdAt: '2026-12-01T10:00:00.000Z',
          reflectionId: 'refl-symmd12345',
        }),
        { roleCode: 'outpatient-doctor', sessionId: 'sess-sym-md' },
        { enabledOverride: true, nodeEnv: 'test' },
      ),
    ).rejects.toThrow(/symbolic link/i)
    expect(await readFile(outsideFile, 'utf8')).toBe('DO_NOT_OVERWRITE')
  })

  it('enforces maxFiles pruning, maxFileBytes UTF-8 truncation, and index.jsonl line/byte rotation', async () => {
    expect(DEFAULT_MAX_REFLECTION_FILES).toBe(100)
    expect(DEFAULT_MAX_REFLECTION_FILE_BYTES).toBe(64 * 1024)
    expect(DEFAULT_MAX_INDEX_BYTES).toBe(512 * 1024)
    expect(DEFAULT_MAX_INDEX_LINES).toBe(500)

    // 1. maxFiles pruning & maxIndexLines rotation
    const quotaDir = await createTempDir('clinmesh-dev-refl-quota-')
    const createdFiles: string[] = []
    for (let i = 1; i <= 5; i += 1) {
      const saved = await persistDevReflectionToDisk(
        quotaDir,
        buildSampleReflection({
          reflectionId: `refl-item000${i}`,
          createdAt: `2026-12-0${i}T10:00:00.000Z`,
          title: `反思记录 #${i}`,
        }),
        { roleCode: 'outpatient-doctor', sessionId: `sess-q-${i}` },
        {
          enabledOverride: true,
          nodeEnv: 'test',
          maxFiles: 3,
          maxIndexLines: 3,
        },
      )
      expect(saved).toBeTruthy()
      createdFiles.push(saved!)
      // Stamp increasing mtime so oldest files are deterministically older even on coarse FS clocks
      const ts = new Date(Date.UTC(2026, 11, i, 10, 0, 0))
      await utimes(join(quotaDir, saved!), ts, ts)
    }

    const remainingMd = (await readdir(quotaDir))
      .filter(name => name.endsWith('.md'))
      .sort()
    expect(remainingMd).toHaveLength(3)
    expect(remainingMd).toEqual(createdFiles.slice(-3).sort())

    const indexLines = (await readFile(join(quotaDir, 'index.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { reflectionId: string; title: string })
    expect(indexLines).toHaveLength(3)
    expect(indexLines.map(item => item.reflectionId)).toEqual([
      'refl-item0003',
      'refl-item0004',
      'refl-item0005',
    ])

    // 2. maxFileBytes truncation preserves valid UTF-8 with truncation notice
    const bigFileDir = await createTempDir('clinmesh-dev-refl-bytes-')
    const maxFileBytes = 384
    const bigSaved = await persistDevReflectionToDisk(
      bigFileDir,
      buildSampleReflection({
        reflectionId: 'refl-oversized1',
        symptom: '中文超长临床症状描述'.repeat(200),
        rootCause: '超长根因说明'.repeat(200),
        suggestedFix: '超长优化方案'.repeat(200),
      }),
      { roleCode: 'outpatient-doctor', sessionId: 'sess-big' },
      {
        enabledOverride: true,
        nodeEnv: 'test',
        maxFileBytes,
      },
    )
    expect(bigSaved).toBeTruthy()
    const writtenMd = await readFile(join(bigFileDir, bigSaved!), 'utf8')
    expect(Buffer.byteLength(writtenMd, 'utf8')).toBeLessThanOrEqual(maxFileBytes)
    expect(writtenMd).toContain('[Truncated: exceeded max dev reflection file size]')
    expect(writtenMd).not.toContain('\uFFFD')

    // 3. maxIndexBytes caps index.jsonl byte size while keeping newest valid JSONL lines
    const indexBytesDir = await createTempDir('clinmesh-dev-refl-idxbytes-')
    const maxIndexBytes = 520
    for (let i = 1; i <= 6; i += 1) {
      await persistDevReflectionToDisk(
        indexBytesDir,
        buildSampleReflection({
          reflectionId: `refl-idxb000${i}`,
          createdAt: `2026-12-0${i}T10:00:00.000Z`,
          title: `索引字节配额测试标题编号_${i}_用于验证轮转截断`,
        }),
        { roleCode: 'outpatient-doctor', sessionId: `sess-ib-${i}` },
        {
          enabledOverride: true,
          nodeEnv: 'test',
          maxIndexBytes,
          maxIndexLines: 100,
        },
      )
    }
    const rawIdx = await readFile(join(indexBytesDir, 'index.jsonl'), 'utf8')
    expect(Buffer.byteLength(rawIdx, 'utf8')).toBeLessThanOrEqual(maxIndexBytes)
    const parsedIdx = rawIdx.trim().split('\n').map(line => JSON.parse(line) as { reflectionId: string })
    expect(parsedIdx.length).toBeGreaterThanOrEqual(1)
    expect(parsedIdx.length).toBeLessThan(6)
    expect(parsedIdx[parsedIdx.length - 1]?.reflectionId).toBe('refl-idxb0006')
  })
})

describe('agent-dev-reflection clearConversation cleanup', () => {
  it('clears both per-conversation turn state and watchdog cooldown state', () => {
    const runtime = createDevReflectionRuntime({
      enabled: true,
      consecutiveErrorThreshold: 2,
      cooldownMinutes: 10,
    })
    const conversationId = 909

    // Trigger watchdog once -> sets both stateByConversation and lastWatchdogAtByConversation
    runtime.startTurn(conversationId)
    runtime.recordToolOutcome(conversationId, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    runtime.recordToolOutcome(conversationId, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    expect(runtime.getTelemetry(conversationId).turnErrors).toBe(2)

    const first = runtime.buildFallbackWatchdogReflection(conversationId)
    expect(first).not.toBeNull()

    // Second turn inside 10-minute cooldown is suppressed
    runtime.startTurn(conversationId)
    runtime.recordToolOutcome(conversationId, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    runtime.recordToolOutcome(conversationId, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    expect(runtime.buildFallbackWatchdogReflection(conversationId)).toBeNull()

    // Clear conversation -> resets telemetry and drops both maps cleanly
    runtime.clearConversation(conversationId)
    expect(runtime.getTelemetry(conversationId)).toEqual({
      turnToolCalls: 0,
      turnErrors: 0,
      turnApprovals: 0,
      turnDurationMs: 0,
      topErrorCode: null,
    })
    expect(runtime.buildFallbackWatchdogReflection(conversationId)).toBeNull()

    // Starting a new turn after clearConversation fires immediately (cooldown map entry was removed!)
    runtime.startTurn(conversationId)
    runtime.recordToolOutcome(conversationId, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    runtime.recordToolOutcome(conversationId, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    expect(runtime.buildFallbackWatchdogReflection(conversationId)).not.toBeNull()
  })

  it('redacts underscore-prefixed env secrets without over-redacting max_tokens and blocks ..subdir under repo .dev-reflections in test env', () => {
    const raw = [
      'BAILIAN_TOKEN=bailian_raw_991122',
      'BETTER_AUTH_SECRET=better_auth_super_secret_32',
      'DASHSCOPE_API_KEY=dashscope_custom_key_val',
      'DATABASE_PASSWORD=hunter2_secret',
      'max_tokens=4096',
    ].join('\n')
    const redacted = redactSensitiveDevText(raw)
    expect(redacted).not.toContain('bailian_raw_991122')
    expect(redacted).not.toContain('better_auth_super_secret_32')
    expect(redacted).not.toContain('dashscope_custom_key_val')
    expect(redacted).not.toContain('hunter2_secret')
    expect(redacted).toContain('max_tokens=4096')

    // A child directory starting with `..` inside repo `.dev-reflections` MUST still be blocked in test env
    expect(isDevReflectionDiskWriteAllowed({
      nodeEnv: 'test',
      enabledOverride: true,
      outputDir: join(resolveDevReflectionDir(), '..subdir'),
    })).toBe(false)
  })

  it('serializes concurrent index.jsonl rotations without lost updates and strictly enforces maxIndexBytes ceiling', async () => {
    const dir = await createTempDir()

    // 1. Five concurrent saves to the same directory must all survive in index.jsonl
    await Promise.all(
      [1, 2, 3, 4, 5].map(idx => persistDevReflectionToDisk(
        dir,
        buildSampleReflection({
          reflectionId: `refl-conc-${idx}`,
          title: `并发反思工单 #${idx}`,
          createdAt: `2026-12-01T10:00:0${idx}.000Z`,
        }),
        { roleCode: 'doctor', sessionId: `asess-conc-${idx}` },
        { enabledOverride: true },
      )),
    )
    const concurrentIndex = await readFile(join(dir, 'index.jsonl'), 'utf8')
    const concurrentLines = concurrentIndex.trim().split('\n').map(line => JSON.parse(line) as { reflectionId: string })
    expect(concurrentLines).toHaveLength(5)
    expect(new Set(concurrentLines.map(item => item.reflectionId))).toEqual(
      new Set(['refl-conc-1', 'refl-conc-2', 'refl-conc-3', 'refl-conc-4', 'refl-conc-5']),
    )

    // 2. Hard maxIndexBytes ceiling (128 B) is never exceeded even with oversized reflectionId & createdAt
    const tinyDir = await createTempDir()
    await persistDevReflectionToDisk(
      tinyDir,
      buildSampleReflection({
        reflectionId: `refl-${'x'.repeat(300)}`,
        createdAt: `2026-12-01T10:00:00.000Z-${'y'.repeat(200)}`,
        title: '非常长的工单标题用于验证字节上限裁剪行为'.repeat(8),
      }),
      { roleCode: 'doctor', sessionId: 'asess-tiny' },
      { enabledOverride: true, maxIndexBytes: 128 },
    )
    const tinyIndex = await readFile(join(tinyDir, 'index.jsonl'), 'utf8')
    expect(Buffer.byteLength(tinyIndex, 'utf8')).toBeLessThanOrEqual(128)

    // 3. Quota pruning ONLY counts and removes exporter-owned reflection files, never user README/notes
    const mixedDir = await createTempDir()
    const readmePath = join(mixedDir, 'README.md')
    const customNotesPath = join(mixedDir, '2026-10-01-my-notes.md')
    await writeFile(readmePath, '# Developer README\n', 'utf8')
    await writeFile(customNotesPath, '# Custom notes\n', 'utf8')
    const oldTime = new Date('2026-01-01T00:00:00.000Z')
    await utimes(readmePath, oldTime, oldTime)
    await utimes(customNotesPath, oldTime, oldTime)

    for (let i = 1; i <= 3; i += 1) {
      await persistDevReflectionToDisk(
        mixedDir,
        buildSampleReflection({
          reflectionId: `refl-owned-${i}`,
          createdAt: `2026-12-0${i}T10:00:00.000Z`,
        }),
        { roleCode: 'doctor', sessionId: `asess-owned-${i}` },
        { enabledOverride: true, maxFiles: 2 },
      )
    }
    const remainingFiles = await readdir(mixedDir)
    expect(remainingFiles).toContain('README.md')
    expect(remainingFiles).toContain('2026-10-01-my-notes.md')
    const ownedRemaining = remainingFiles.filter(name => name.endsWith('.md') && name !== 'README.md' && name !== '2026-10-01-my-notes.md')
    expect(ownedRemaining).toHaveLength(2)

    // 4. Unrelated user-managed index.jsonl in a mixed-use outputDir is preserved untouched
    const foreignDir = await createTempDir()
    const foreignIndexPath = join(foreignDir, 'index.jsonl')
    const foreignOriginal = '{"dataset":"user-corpus","record":1,"payload":"do-not-delete"}\n{"dataset":"user-corpus","record":2}\n'
    await writeFile(foreignIndexPath, foreignOriginal, 'utf8')

    await persistDevReflectionToDisk(
      foreignDir,
      buildSampleReflection({ reflectionId: 'refl-isolated-1' }),
      { roleCode: 'doctor', sessionId: 'asess-isolated-1' },
      { enabledOverride: true, maxIndexLines: 1, maxIndexBytes: 256 },
    )
    expect(await readFile(foreignIndexPath, 'utf8')).toBe(foreignOriginal)
    const isolatedIndex = await readFile(join(foreignDir, 'dev-reflections.index.jsonl'), 'utf8')
    expect(isolatedIndex).toContain('refl-isolated-1')
    expect(Buffer.byteLength(isolatedIndex, 'utf8')).toBeLessThanOrEqual(256)

    // 5. Even when both index.jsonl and dev-reflections.index.jsonl hold unrelated user data, both stay untouched
    const doubleForeignDir = await createTempDir()
    const foreignPrimary = '{"user":"primary-keep"}\n'
    const foreignFallback = '{"user":"fallback-keep"}\n'
    await writeFile(join(doubleForeignDir, 'index.jsonl'), foreignPrimary, 'utf8')
    await writeFile(join(doubleForeignDir, 'dev-reflections.index.jsonl'), foreignFallback, 'utf8')
    await persistDevReflectionToDisk(
      doubleForeignDir,
      buildSampleReflection({ reflectionId: 'refl-isolated-2' }),
      { roleCode: 'doctor', sessionId: 'asess-isolated-2' },
      { enabledOverride: true, maxIndexLines: 1, maxIndexBytes: 256 },
    )
    expect(await readFile(join(doubleForeignDir, 'index.jsonl'), 'utf8')).toBe(foreignPrimary)
    expect(await readFile(join(doubleForeignDir, 'dev-reflections.index.jsonl'), 'utf8')).toBe(foreignFallback)
    expect(await readFile(join(doubleForeignDir, 'clinmesh-dev-reflections.index.jsonl'), 'utf8')).toContain('refl-isolated-2')
  })

  it('excludes human approval park wait time from turnDurationMs so long doctor confirmation does not trigger false slow-loop', () => {
    const originalDateNow = Date.now
    let fakeNow = Date.parse('2026-12-13T10:00:00.000Z')
    Date.now = () => fakeNow
    try {
      const runtime = createDevReflectionRuntime({
        enabled: true,
        maxTurnDurationSec: 45,
        minToolCallsForSlowTrigger: 2,
        cooldownMinutes: 0,
      })
      const conversationId = 9819
      runtime.startTurn(conversationId)

      // 2 fast tool calls taking 3 seconds total
      fakeNow += 1_500
      runtime.recordToolOutcome(conversationId, 'macro_clinical_briefing', true)
      fakeNow += 1_500
      runtime.recordToolOutcome(conversationId, 'macro_search_clinical_catalog', true)

      // Approval card parked while clinician thinks for 10 minutes!
      runtime.recordApprovalParked(conversationId, 'batch.clinical-orders.confirm')
      fakeNow += 600_000
      runtime.recordApprovalResumed(conversationId)

      // Post-approval execution takes 4 seconds
      fakeNow += 4_000
      runtime.recordToolOutcome(conversationId, 'batch_confirm_clinical_orders', true)

      const telemetry = runtime.getTelemetry(conversationId)
      expect(telemetry.turnToolCalls).toBe(3)
      expect(telemetry.turnApprovals).toBe(1)
      expect(telemetry.turnDurationMs).toBe(7_000)
      expect(runtime.buildFallbackWatchdogReflection(conversationId)).toBeNull()
    } finally {
      Date.now = originalDateNow
    }
  })
})
