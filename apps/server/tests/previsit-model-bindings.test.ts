import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { LLM_RUNTIME_HEADERS as names } from '@clinmesh/contracts/agent-sessions'
import { PrevisitModelBindings } from '../src/infrastructure/agents/previsit-model-bindings.ts'
import { ClinMeshProviderRegistry } from '../src/infrastructure/agents/byok-provider-resolver.ts'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-model-bindings-'))
  dirs.push(dir)
  const databasePath = join(dir, 'test.sqlite')
  const open = (authSecret = 'test-auth-secret-with-at-least-32-characters') =>
    new ClinMeshProviderRegistry({ previsitStorage: { databasePath, authSecret } })
  const headers = (model: string) => new Headers({
    [names.mode]: 'live', [names.provider]: 'openai-compatible',
    [names.modelId]: model, [names.apiKey]: 'synthetic-credential-test',
  })
  return { open, headers, file: databasePath + '.previsit-models.enc' }
}

it('恢复工作区与有效签发绑定，保留隔离、优先级和显式清除', async () => {
  const { open, headers, file } = fixture()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  let registry = open()
  registry.syncWorkspaceActiveConfig('a', headers('alpha'))
  registry.syncWorkspaceActiveConfig('b', headers('beta'))
  const bind = (id: string) => registry.bindPrevisitSessionFromHeaders(
    'a', id, new Date(now + 5000).toISOString(), headers('session-model'), new Date(now).toISOString(),
  )
  expect(bind('s')).toBe(true)
  expect(bind('removed')).toBe(true)
  registry.clearPrevisitSession('removed')
  await registry.close()
  const encrypted = readFileSync(file)
  expect(encrypted.includes('synthetic-credential-test')).toBe(false)
  expect(encrypted.includes('session-model')).toBe(false)
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  registry = open()
  expect(registry.resolvePrevisitTurnConfig('a', 's')?.modelId).toBe('session-model')
  expect(registry.resolvePrevisitTurnConfig('b', 's')?.modelId).toBe('beta')
  expect(registry.resolvePrevisitTurnConfig('a', 'removed')?.modelId).toBe('alpha')
  expect(registry.redact('synthetic-credential-test')).not.toContain('synthetic-credential-test')
  clock.mockReturnValue(now + 5100)
  expect(registry.resolvePrevisitTurnConfig('a', 's')?.modelId).toBe('alpha')
  registry.clearWorkspaceActiveConfig('a')
  await registry.close()
  registry = open()
  const stale = headers('stale-tab')
  stale.set('x-clinmesh-restore-workspace', 'a')
  expect(registry.syncWorkspaceActiveConfig('a', stale).synced).toBe(false)
  expect(registry.resolvePrevisitTurnConfig('a', 's')).toBeNull()
  expect(registry.resolvePrevisitTurnConfig('b')?.modelId).toBe('beta')
  await registry.close()
})

it('拒绝错误密钥或被改写的文件，不回显保存的内容', async () => {
  const { open, headers, file } = fixture()
  const registry = open()
  registry.syncWorkspaceActiveConfig('a', headers('sample-model'))
  await registry.close()
  expect(() => open('different-test-auth-secret-with-at-least-32-characters')).toThrow('无法解密')
  const bytes = readFileSync(file)
  bytes[0] = bytes[0]! ^ 1
  writeFileSync(file, bytes)
  expect(open).toThrow('无法解密')
})

it('本地 CLI 只恢复服务商标识和模型选项，不固化本地凭证', () => {
  const { file } = fixture()
  const options = { databasePath: file + '.local', authSecret: 'test-auth-secret-with-at-least-32-characters' }
  const store = new PrevisitModelBindings(options)
  store.setWorkspace('a', {
    mode: 'local', localProviderId: 'claude:local', modelId: 'test-model',
    apiKey: 'discard-this', baseUrl: 'https://discard.invalid',
  })
  store.close()
  const reopened = new PrevisitModelBindings(options)
  const headers = reopened.resolve('a')
  expect(headers?.get(names.localProvider)).toBe('claude:local')
  expect(headers?.get(names.modelId)).toBe('test-model')
  expect(headers?.has(names.apiKey)).toBe(false)
  expect(headers?.has(names.baseUrl)).toBe(false)
  reopened.close()
})
