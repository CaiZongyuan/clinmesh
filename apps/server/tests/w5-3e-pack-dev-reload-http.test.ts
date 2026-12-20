import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { adminDiseasePackEnablementResponseSchema, adminDiseasePackInstallResponseSchema, adminDiseasePackVersionsResponseSchema, diseasePackCatalogListSchema, diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { activeHisOperationsResponseSchema } from '@clinmesh/contracts/his-operations'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { createClinMeshRuntime, type CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { assembleDiseasePackArtifact, DiseasePackExamService, DISEASE_PACK_DECLARATION_READ_PORT, type LoadedDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { generateKeyPairSync, sign } from 'node:crypto'
import { serializeDiseasePackSigningPayload } from '@clinmesh/core/disease-pack'
import { runCli } from '../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../cli/src/runtime.ts'
import { createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const roots: string[] = []
const runtimes: Awaited<ReturnType<typeof createClinMeshRuntime>>[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  vi.unstubAllEnvs()
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function candidate(version = '1.0.0', options: Parameters<typeof artifactExamFixture>[0] = {}, manifest: Record<string, unknown> = {}) {
  const base = artifactExamFixture({ ...options, version })
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [], referenceDataDependencies: [], ...manifest })))
  return assembleDiseasePackArtifact(files)
}
function save(path: string, artifact: LoadedDiseasePackArtifact) {
  rmSync(path, { recursive: true, force: true })
  for (const [name, bytes] of artifact.files) {
    mkdirSync(dirname(join(path, name)), { recursive: true })
    writeFileSync(join(path, name), bytes)
  }
}
async function open(extra: Partial<CreateClinMeshRuntimeOptions> = {}, worldMode: 'sandbox' | 'live' = 'sandbox') {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-843-'))
  roots.push(root)
  mkdirSync(join(root, 'author'))
  const directory = join(root, 'author', 'candidate')
  if (worldMode === 'live') await initializeLiveWorld({ databasePath: join(root, 'main.sqlite'), adminEmail: 'admin@synthetic.example', adminDisplayName: '合成管理员', adminPassword: 'Synthetic-Password-Aa1!' })
  const runtime = await createClinMeshRuntime({
    databasePath: join(root, 'main.sqlite'), authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-843',
    cursorSecret: 'synthetic-cursor-secret-843', ...(worldMode === 'sandbox' ? { demoPassword: 'Synthetic-Password-Aa1!' } : {}), migrationMode: 'apply',
    trustedOrigins: ['http://localhost'], skipStartupExamVerification: true, isDevelopmentMode: true,
    diseasePackDevDirectories: { root: join(root, 'author'), directories: { candidate: 'candidate' } },
    chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
    ...(worldMode === 'live' ? { assembly: { worldMode, capabilityScope: 'specialist-lite' as const, enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds'] as const } } : {}),
    ...extra,
  })
  runtimes.push(runtime)
  const login = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email: worldMode === 'sandbox' ? 'admin@demo.clinmesh.local' : 'admin@synthetic.example', password: 'Synthetic-Password-Aa1!' }) })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  const actor = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  const post = async (path: string, body: unknown, key: string) => {
    const response = await runtime.app.request(path, { method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': actor.practitionerRoleId! }, body: JSON.stringify(body) })
    if (response.ok) {
      const schema = path.endsWith('/dev-reload') ? adminDiseasePackInstallResponseSchema : adminDiseasePackEnablementResponseSchema
      schema.parse(await response.clone().json())
    }
    return response
  }
  const reload = (key: string, body: unknown = { directoryKey: 'candidate' }) => post('/api/his/v1/admin/disease-packs/dev-reload', body, key)
  const list = async () => {
    const response = await runtime.app.request('/api/his/v1/admin/disease-packs/versions?packId=independent-exam', { headers: { cookie } })
    expect(response.status).toBe(200)
    return adminDiseasePackVersionsResponseSchema.parse(await response.json()).items
  }
  return { root, directory, runtime, cookie, actor, post, reload, list, declarations: runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT) }
}

it.each([
  ['独立版本', () => candidate('2.0.0', { operatorId: 'next-double' })],
  ['同版本内容变化', () => candidate('1.0.0', {}, { titleZh: '先读取但未提交的快照' })],
  ['跨版本算子锁变化', () => candidate('2.0.0', {
    source: 'function evaluate(){return JSON.stringify({kind:"quantity",unit:"mmol/L",value:5.2})}',
  })],
] as const)('并发同键重载只发布胜出回执对应的版本与算子锁：%s', async (_, pendingSnapshot) => {
  const w = await open()
  const winner = candidate()
  save(w.directory, pendingSnapshot())
  let notifyExamDone!: () => void
  let releaseExam!: () => void
  const examDone = new Promise<void>(resolve => { notifyExamDone = resolve })
  const resume = new Promise<void>(resolve => { releaseExam = resolve })
  const original = DiseasePackExamService.prototype.runArtifactExam
  const barrier = vi.spyOn(DiseasePackExamService.prototype, 'runArtifactExam').mockImplementationOnce(async function (this: DiseasePackExamService, ...args) {
    const result = await original.apply(this, args)
    notifyExamDone()
    await resume
    return result
  })
  const pending = w.reload('concurrent-reload')
  let committed: Response
  try {
    await examDone
    save(w.directory, winner)
    committed = await w.reload('concurrent-reload')
  } finally {
    releaseExam()
  }
  const replay = await pending
  barrier.mockRestore()
  expect(committed.status).toBe(200)
  expect(replay.status, replay.ok ? undefined : await replay.clone().text()).toBe(200)
  const receipt = adminDiseasePackInstallResponseSchema.parse(await committed.json())
  expect(receipt.version.contentHash).toBe(winner.contentHash)
  expect(adminDiseasePackInstallResponseSchema.parse(await replay.json())).toEqual(receipt)
  expect((await w.list()).map(item => item.contentHash)).toEqual([winner.contentHash])
  expect(w.declarations.getDeclaration('independent-exam', '1.0.0')?.contentHash).toBe(winner.contentHash)
  expect(w.declarations.getDeclaration('independent-exam', '2.0.0')).toBeUndefined()
  save(w.directory, candidate('2.0.0', { operatorId: 'next-double', source: 'function evaluate(){return JSON.stringify({kind:"quantity",unit:"mmol/L",value:5.2})}' }))
  expect((await w.reload('fresh-reload')).status).toBe(200)
}, 60_000)

it('登记目录显式重载只安装，单独启用后读取新版本，同键恢复不再读取目录', async () => {
  const w = await open()
  const old = candidate()
  save(w.directory, old)
  const response = await w.reload('reload-v1')
  expect(response.status, await response.clone().text()).toBe(200)
  const installed = adminDiseasePackInstallResponseSchema.parse(await response.json())
  expect(installed).toMatchObject({ installed: true, version: { packVersion: '1.0.0', trustLevel: 'dev-unsigned', contentHash: old.contentHash, examResult: { passed: true, llmInvocationCount: 0 } } })
  expect((await w.list())[0]!.enablements).toEqual([])
  const scope = { kind: 'hospital' as const }
  expect(w.declarations.listEnabledDeclarations(w.actor, scope).some(pack => pack.manifest.id === old.manifest.id)).toBe(false)
  const enable = async (version: string, revision: number) => {
    const result = await w.post(`/api/his/v1/admin/disease-packs/${old.manifest.id}/enable`, { packVersion: version, scope, expectedRevision: revision }, `enable-${version}`)
    expect(result.status, await result.clone().text()).toBe(200)
    return adminDiseasePackEnablementResponseSchema.parse(await result.json()).enablement
  }
  expect((await enable('1.0.0', 0)).revision).toBe(1)
  const previous = w.declarations.listEnabledDeclarations(w.actor, scope).find(pack => pack.manifest.id === old.manifest.id)!
  save(w.directory, candidate('2.0.0'))
  expect(w.declarations.listEnabledDeclarations(w.actor, scope).find(pack => pack.manifest.id === old.manifest.id)!.manifest.version).toBe('1.0.0')
  const newer = await w.reload('reload-v2')
  expect(newer.status, await newer.clone().text()).toBe(200)
  expect(w.declarations.listEnabledDeclarations(w.actor, scope).find(pack => pack.manifest.id === old.manifest.id)!.manifest.version).toBe('1.0.0')
  expect((await w.list()).map(pack => pack.packVersion).sort()).toEqual(['1.0.0', '2.0.0'])
  expect((await enable('2.0.0', 1)).revision).toBe(2)
  expect(previous.manifest.version).toBe('1.0.0')
  const catalog = await w.runtime.app.request('/api/his/v1/catalogs/disease-packs', { headers: { cookie: w.cookie } })
  expect(catalog.status).toBe(200)
  expect(diseasePackCatalogListSchema.parse(await catalog.json()).items.find(pack => pack.id === old.manifest.id)!.version).toBe('2.0.0')
  const subject = await createTriagedCase(w.runtime, 'Synthetic-Password-Aa1!')
  const clinical = async () => {
    const response = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/disease-packs`, { headers: { cookie: subject.doctorCookie } })
    expect(response.status, await response.clone().text()).toBe(200)
    return diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(pack => pack.packId === old.manifest.id)
  }
  expect((await clinical())!.version).toBe('2.0.0')
  rmSync(w.directory, { recursive: true })
  const replayed = await w.reload('reload-v1')
  expect(replayed.status).toBe(200)
  expect(adminDiseasePackInstallResponseSchema.parse(await replayed.json())).toEqual(installed)
  expect((await w.list()).find(pack => pack.packVersion === '2.0.0')!.enablements![0]!.revision).toBe(2)
}, 60_000)

it('与正式制品格式一致接受多级算子目录，完整快照仍经真实沙箱考卷', async () => {
  const w = await open()
  const base = candidate()
  const files = new Map(base.files)
  const oldPath = base.manifest.operators[0]!.entryFile
  const entryFile = 'operators/quantity/v1/build/double.js'
  files.set(entryFile, files.get(oldPath)!)
  files.delete(oldPath)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, operators: base.manifest.operators.map(operator => ({ ...operator, entryFile })) })))
  files.set('checksums.json', Buffer.from(JSON.stringify({ files: base.checksums.map(file => ({ ...file, path: file.path === oldPath ? entryFile : file.path })) })))
  const artifact = assembleDiseasePackArtifact(files)
  save(w.directory, artifact)
  const response = await w.reload('nested-operator')
  expect(response.status, await response.clone().text()).toBe(200)
  expect(adminDiseasePackInstallResponseSchema.parse(await response.json()).version).toMatchObject({ contentHash: artifact.contentHash, examResult: { passed: true, llmInvocationCount: 0 } })
}, 60_000)

it('正式门禁在开发重载仍生效：内容、实现、签名、兼容和考卷失败保持上一版本', async () => {
  const w = await open()
  const old = candidate()
  save(w.directory, old)
  const installed = await w.reload('original-reload')
  expect(installed.status).toBe(200)
  const originalVersion = adminDiseasePackInstallResponseSchema.parse(await installed.json()).version
  expect((await w.post('/api/his/v1/admin/disease-packs/independent-exam/enable', { packVersion: '1.0.0', scope: { kind: 'hospital' }, expectedRevision: 0 }, 'original-enable')).status).toBe(200)
  const tampered = candidate('2.0.0')
  const badFiles = new Map(tampered.files)
  badFiles.set('operators/double.js', Buffer.from('function evaluate() { return "{}" }'))
  const badChecksum = { ...tampered, files: badFiles }
  const keys = generateKeyPairSync('ed25519')
  const signed = candidate('2.0.0', {}, { publisher: 'untrusted-synthetic', signingKeyId: 'untrusted-key' })
  const signedFiles = new Map(signed.files)
  signedFiles.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: 'untrusted-key', signature: sign(null, Buffer.from(serializeDiseasePackSigningPayload({ manifest: signed.manifest, files: signed.checksums })), keys.privateKey).toString('base64') })))
  for (const [artifact, code, status] of [
    [candidate('1.0.0', {}, { titleZh: '改变内容但未升包版本' }), 'PACK_VERSION_CONTENT_CONFLICT', 409],
    [candidate('2.0.0', { source: 'function evaluate() { return JSON.stringify({kind:"quantity",unit:"mmol/L",value:99}) }' }), 'PACK_OPERATOR_VERSION_CONFLICT', 409],
    [badChecksum, 'PACK_SIGNATURE_INVALID', 422],
    [candidate('2.0.0', {}, { platformVersionRange: '>=9999.0.0' }), 'PACK_INCOMPATIBLE', 422],
    [candidate('2.0.0', { expectedValue: 99 }), 'PACK_EXAM_FAILED', 422],
    [assembleDiseasePackArtifact(signedFiles), 'PACK_PUBLISHER_UNTRUSTED', 422],
  ] as const) {
    save(w.directory, artifact)
    await denied(await w.reload(`reject-${code}`), code, status)
    const versions = await w.list()
    expect(versions).toHaveLength(1)
    expect(versions[0]).toMatchObject({ contentHash: old.contentHash, enablements: [{ packVersion: '1.0.0', revision: 1, status: 'enabled' }] })
    expect(w.declarations.getDeclaration(old.manifest.id, '1.0.0')!.contentHash).toBe(old.contentHash)
  }
  save(w.directory, old)
  const repeated = await w.reload('same-content-new-intent')
  expect(repeated.status, await repeated.clone().text()).toBe(200)
  expect(adminDiseasePackInstallResponseSchema.parse(await repeated.json()).version).toEqual(originalVersion)
  expect(await w.list()).toHaveLength(1)
}, 60_000)

it('管理员真实 CLI 显式重载，提交失败沿原键恢复，启用修订冲突不改当前项', async () => {
  const w = await open()
  save(w.directory, candidate())
  const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'admin' },
    fetch: async (input, init) => w.runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
    profiles: { load: async () => ({ cookie: w.cookie, serverUrl: 'http://localhost', practitionerRoleId: w.actor.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
  })
  const run = async (args: string[], input = '') => {
    let output = ''
    let error = ''
    const exit = await runCli(['--output', 'json', ...args], { stdout: { write: value => { output += value } }, stderr: { write: value => { error += value } } }, { ...dependencies, readStdin: async () => input })
    return { exit, output, error }
  }
  const args = ['admin', 'disease-packs', 'dev-reload', '--input', '-', '--idempotency-key', 'cli-reload-intent', '--yes']
  w.runtime.database.driver.exec("CREATE TRIGGER reject_dev_receipt BEFORE INSERT ON command_receipt WHEN NEW.operation='admin.disease-packs.dev-reload' BEGIN SELECT RAISE(ABORT,'synthetic-commit-failure'); END")
  const failed = await run(args, JSON.stringify({ directoryKey: 'candidate' }))
  expect(failed.exit).not.toBe(0)
  expect(await w.list()).toEqual([])
  w.runtime.database.driver.exec('DROP TRIGGER reject_dev_receipt')
  const result = await run(args, JSON.stringify({ directoryKey: 'candidate' }))
  expect(result.exit, result.error).toBe(0)
  expect(JSON.parse(result.output)).toMatchObject({ ok: true, data: { installed: true, version: { packVersion: '1.0.0', trustLevel: 'dev-unsigned' } } })
  const enabled = await run(['admin', 'disease-packs', 'enable', '--input', '-', '--idempotency-key', 'cli-enable-intent', '--yes'], JSON.stringify({ packId: 'independent-exam', packVersion: '1.0.0', scope: { kind: 'hospital' }, expectedRevision: 0 }))
  expect(enabled.exit, enabled.error).toBe(0)
  save(w.directory, candidate('2.0.0'))
  const newer = await run(['admin', 'disease-packs', 'dev-reload', '--input', '-', '--idempotency-key', 'cli-reload-newer', '--yes'], JSON.stringify({ directoryKey: 'candidate' }))
  expect(newer.exit, newer.error).toBe(0)
  await denied(await w.post('/api/his/v1/admin/disease-packs/independent-exam/enable', { packVersion: '2.0.0', scope: { kind: 'hospital' }, expectedRevision: 0 }, 'stale-enable-intent'), 'PACK_ENABLEMENT_REV_CONFLICT', 409)
  expect((await w.list()).find(version => version.packVersion === '1.0.0')!.enablements).toMatchObject([{ revision: 1, status: 'enabled' }])
  rmSync(w.directory, { recursive: true })
  const replayed = await run(args, JSON.stringify({ directoryKey: 'candidate' }))
  expect(replayed.exit, replayed.error).toBe(0)
  expect(JSON.parse(replayed.output)).toEqual(JSON.parse(result.output))
  const receipt = await run(['command', 'receipt', 'get', '--operation-id', 'admin.disease-packs.dev-reload', '--idempotency-key', 'cli-reload-intent'])
  expect(receipt.exit, receipt.error).toBe(0)
  expect(JSON.parse(receipt.output)).toMatchObject({ ok: true, data: { status: 'completed' } })
}, 60_000)

async function denied(response: Response, code: string, status: number) {
  expect(response.status, await response.clone().text()).toBe(status)
  expect(apiErrorSchema.parse(await response.json())).toMatchObject({ error: { code } })
}
async function discovery(w: Awaited<ReturnType<typeof open>>) {
  const response = await w.runtime.app.request('/api/his/v1/operations', { headers: { cookie: w.cookie } })
  expect(response.status, await response.clone().text()).toBe(200)
  return activeHisOperationsResponseSchema.parse(await response.json()).operations
}

it.each(['live', 'production', 'production-override', 'capability-disabled', 'database-world-mismatch'] as const)('%s 在开发文件读取前拒绝，发现面隐藏且不产生成功版本或回执', async mode => {
  const w = await open(mode === 'capability-disabled' ? { diseasePackDevDirectories: undefined } : mode === 'production' ? { isDevelopmentMode: false } : {}, mode === 'live' ? 'live' : 'sandbox')
  if (mode === 'production-override') vi.stubEnv('NODE_ENV', 'production')
  if (mode === 'database-world-mismatch') w.runtime.database.driver.prepare("UPDATE workspace SET world_mode='live' WHERE workspace_id=?").run(w.actor.workspaceId)
  save(w.directory, candidate())
  const probes = (['realpathSync', 'lstatSync', 'readdirSync', 'openSync', 'readFileSync'] as const).map(name => vi.spyOn(fs, name))
  syncBuiltinESMExports()
  await denied(await w.reload('forbidden'), 'PACK_DEV_RELOAD_NOT_ALLOWED', 403)
  await denied(await w.runtime.app.request('/api/his/v1/admin/disease-packs/dev-reload', {
    method: 'POST', headers: { cookie: w.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': w.actor.practitionerRoleId! }, body: '{invalid-json',
  }), 'PACK_DEV_RELOAD_NOT_ALLOWED', 403)
  expect((await discovery(w)).some(operation => operation.id === 'admin.disease-packs.dev-reload')).toBe(false)
  for (const probe of probes) {
    expect(probe.mock.calls.filter(args => String(args[0]).includes(join(w.root, 'author')))).toEqual([])
    probe.mockRestore()
  }
  syncBuiltinESMExports()
  expect(await w.list()).toEqual([])
  expect(w.runtime.database.driver.prepare("SELECT count(*) AS count FROM command_receipt WHERE operation='admin.disease-packs.dev-reload'").get()).toEqual({ count: 0 })
}, 60_000)

it('只允许管理员人类、受信 Origin、登记逻辑键与窄输入，不接受任意路径或自报模式', async () => {
  const w = await open()
  save(w.directory, candidate())
  expect((await discovery(w)).find(operation => operation.id === 'admin.disease-packs.dev-reload')).toMatchObject({ roles: ['administrator'], identities: ['human'], risk: 'high-risk-write', mode: 'command', worlds: ['sandbox'] })
  await denied(await w.reload('unknown-key', { directoryKey: 'unknown' }), 'PACK_DIR_NOT_ALLOWED', 400)
  for (const input of [{ directoryKey: '../candidate' }, { directoryKey: w.directory }, { directoryKey: 'candidate', path: w.directory }, { directoryKey: 'candidate', worldMode: 'sandbox', isDevelopmentMode: true }, { directoryKey: 'candidate', trustLevel: 'builtin' }]) {
    await denied(await w.reload('arbitrary-input', input), 'INVALID_INPUT', 400)
  }
  const login = await w.runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: 'Synthetic-Password-Aa1!' }) })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  const actor = (await w.runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  await denied(await w.runtime.app.request('/api/his/v1/admin/disease-packs/dev-reload', { method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'not-admin', 'x-clinmesh-practitioner-role': actor.practitionerRoleId! }, body: JSON.stringify({ directoryKey: 'candidate' }) }), 'ROLE_NOT_ALLOWED', 403)
  const untrustedOrigin = await w.runtime.app.request('/api/his/v1/admin/disease-packs/dev-reload', { method: 'POST', headers: { cookie: w.cookie, origin: 'https://untrusted.example', 'content-type': 'application/json', 'idempotency-key': 'untrusted-origin', 'x-clinmesh-practitioner-role': w.actor.practitionerRoleId! }, body: JSON.stringify({ directoryKey: 'candidate' }) })
  await denied(untrustedOrigin, 'CSRF_REJECTED', 403)
  expect(await w.list()).toEqual([])
}, 60_000)

it('启动后配置根上级被替换为链接，首次重载在读取制品前拒绝', async () => {
  const base = mkdtempSync(join(tmpdir(), 'clinmesh-843-parent-'))
  roots.push(base)
  const parent = join(base, 'original')
  const root = join(parent, 'author')
  const redirected = join(base, 'redirected')
  mkdirSync(root, { recursive: true })
  const w = await open({ diseasePackDevDirectories: { root, directories: { candidate: 'candidate' } } })
  save(join(redirected, 'author', 'candidate'), candidate())
  fs.renameSync(parent, join(base, 'moved'))
  symlinkSync(redirected, parent, 'dir')
  const probes = (['readdirSync', 'openSync', 'readFileSync'] as const).map(name => vi.spyOn(fs, name))
  syncBuiltinESMExports()
  const response = await w.reload('redirected-parent')
  expect(response.status).toBe(422)
  await denied(response, 'PACK_ARCHIVE_REJECTED', 422)
  for (const probe of probes) {
    expect(probe.mock.calls.filter(args => String(args[0]).startsWith(base))).toEqual([])
    probe.mockRestore()
  }
  syncBuiltinESMExports()
  expect(await w.list()).toEqual([])
  expect(w.runtime.database.driver.prepare("SELECT count(*) AS count FROM command_receipt WHERE operation='admin.disease-packs.dev-reload'").get()).toEqual({ count: 0 })
}, 60_000)

it.each(['root', 'parent', 'file'] as const)('拒绝 %s 符号链接逃逸，上一启用版本保持不变', async kind => {
  const w = await open()
  save(w.directory, candidate())
  expect((await w.reload('safe-install')).status).toBe(200)
  expect((await w.post('/api/his/v1/admin/disease-packs/independent-exam/enable', { packVersion: '1.0.0', scope: { kind: 'hospital' }, expectedRevision: 0 }, 'safe-enable')).status).toBe(200)
  const outside = join(w.root, 'outside')
  save(outside, candidate('2.0.0'))
  if (kind === 'root') {
    rmSync(w.directory, { recursive: true })
    symlinkSync(outside, w.directory, 'dir')
  } else if (kind === 'parent') {
    rmSync(join(w.root, 'author'), { recursive: true })
    symlinkSync(w.root, join(w.root, 'author'), 'dir')
  } else {
    const file = join(w.directory, 'manifest.json')
    rmSync(file)
    symlinkSync(join(outside, 'manifest.json'), file)
  }
  await denied(await w.reload('escape-directory'), 'PACK_ARCHIVE_REJECTED', 422)
  expect((await w.list()).map(version => ({ version: version.packVersion, enablements: version.enablements?.map(row => ({ status: row.status, revision: row.revision })) }))).toEqual([{ version: '1.0.0', enablements: [{ status: 'enabled', revision: 1 }] }])
}, 60_000)

it('读取中修改文件时拒绝半包，修复后用原键恢复且未产生额外安装回执', async () => {
  const w = await open()
  const artifact = candidate()
  save(w.directory, artifact)
  const originalRead = fs.readSync
  let changed = false
  const read = vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    const result = originalRead(...args)
    if (!changed) {
      changed = true
      writeFileSync(join(w.directory, 'manifest.json'), Buffer.concat([Buffer.from(artifact.files.get('manifest.json')!), Buffer.from('\n')]))
    }
    return result
  })
  syncBuiltinESMExports()
  await denied(await w.reload('changing-source'), 'PACK_ARCHIVE_REJECTED', 422)
  read.mockRestore()
  syncBuiltinESMExports()
  expect(changed).toBe(true)
  expect(await w.list()).toEqual([])
  expect(w.declarations.listEnabledDeclarations(w.actor, { kind: 'hospital' }).some(pack => pack.manifest.id === artifact.manifest.id)).toBe(false)
  save(w.directory, artifact)
  const resumed = await w.reload('changing-source')
  expect(resumed.status, await resumed.clone().text()).toBe(200)
  expect(await w.list()).toHaveLength(1)
  const receipt = await w.runtime.app.request('/api/his/v1/command-receipts?operationId=admin.disease-packs.dev-reload&idempotencyKey=changing-source', { headers: { cookie: w.cookie, 'x-clinmesh-practitioner-role': w.actor.practitionerRoleId! } })
  expect(receipt.status).toBe(200)
  expect(commandReceiptLookupSchema.parse(await receipt.json()).status).toBe('completed')
  expect(w.runtime.database.driver.prepare("SELECT count(*) AS count FROM command_receipt WHERE operation='admin.disease-packs.install'").get()).toEqual({ count: 0 })
}, 60_000)
