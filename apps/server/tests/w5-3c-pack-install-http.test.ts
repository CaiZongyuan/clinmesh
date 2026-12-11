import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { create as createTar } from 'tar'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { adminDiseasePackInstallResponseSchema, adminDiseasePackVersionsResponseSchema } from '@clinmesh/contracts/disease-pack'
import { dsapExamRunResponseSchema } from '@clinmesh/contracts/disease-pack-exam'
import { commandResponseSchema, scenarioCommandResponseSchema } from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { serializeDiseasePackSigningPayload } from '@clinmesh/core/disease-pack'
import { assembleDiseasePackArtifact, CLINICAL_EVIDENCE_PORT, DISEASE_PACK_EXAM_SCORER_PORT, ClinicalEvidenceService, DiseasePackInstallService, DiseasePackRegistry, DiseasePackTrustStore, readDiseasePackArchiveFile, readDiseasePackDirectory, type LoadedDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'
import { runDiseasePackArtifactExam } from '../src/disease-pack-exam.ts'
import { runCli } from '../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../cli/src/runtime.ts'
import { createClinMeshRuntime, type CreateClinMeshSliceRuntimeOptions } from '../src/runtime.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { syntheticGuidelineDocument } from './fixtures/guideline-corpus.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const directories: string[] = []
const runtimes: Awaited<ReturnType<typeof createClinMeshRuntime>>[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})
const password = 'Synthetic-Password-Aa1!'
const installPath = '/api/his/v1/admin/disease-packs/install'
const versionsPath = '/api/his/v1/admin/disease-packs/versions'
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'clinmesh-841-'))
  directories.push(path)
  return path
}
function candidate(options: Parameters<typeof artifactExamFixture>[0] = {}, manifestChanges: Record<string, unknown> = {}) {
  const base = artifactExamFixture(options)
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [], ...manifestChanges })))
  return assembleDiseasePackArtifact(files)
}
async function archive(artifact: LoadedDiseasePackArtifact) {
  const root = directory()
  for (const [name, bytes] of artifact.files) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), bytes)
  }
  const chunks: Buffer[] = []
  for await (const chunk of createTar({ cwd: root, gzip: true, portable: true, noMtime: true }, [...artifact.files.keys()])) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('base64')
}
async function open(root = directory(), trustStore = new DiseasePackTrustStore(), worldMode: 'sandbox' | 'live' = 'sandbox', extra: Partial<CreateClinMeshSliceRuntimeOptions> = {}) {
  if (worldMode === 'live' && !existsSync(join(root, 'main.sqlite'))) await initializeLiveWorld({ databasePath: join(root, 'main.sqlite'), adminEmail: 'admin@synthetic.example', adminDisplayName: '合成管理员', adminPassword: password })
  const runtime = await createClinMeshRuntime({
    databasePath: join(root, 'main.sqlite'), authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-841',
    cursorSecret: 'synthetic-cursor-secret-841', ...(worldMode === 'sandbox' ? { demoPassword: password } : {}), migrationMode: 'apply', trustedOrigins: ['http://localhost'],
    diseasePackTrustStore: trustStore, skipStartupExamVerification: true,
    ...(worldMode === 'live' ? { assembly: { capabilityScope: 'specialist-lite' as const, worldMode: 'live' as const, enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds'] as const } } : {}),
    chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
    ...extra,
  })
  runtimes.push(runtime)
  const clinical = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
  if (!(clinical instanceof ClinicalEvidenceService)) throw new Error('缺少真实循证服务')
  const login = async (email = worldMode === 'sandbox' ? 'admin@demo.clinmesh.local' : 'admin@synthetic.example') => {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email, password }) })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')!.split(';')[0]!
  }
  const cookie = await login()
  const admin = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  const install = async (archiveBase64: string, key = createHash('sha256').update(archiveBase64).digest('hex'), extra: Record<string, unknown> = {}, origin = 'http://localhost') => {
    const response = await runtime.app.request(installPath, {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': admin.practitionerRoleId! }, body: JSON.stringify({ archiveBase64, ...extra }),
    })
    if (response.status === 200) adminDiseasePackInstallResponseSchema.parse(await response.clone().json())
    return response
  }
  const list = async () => {
    const response = await runtime.app.request(versionsPath, { headers: { cookie } })
    expect(response.status).toBe(200)
    return adminDiseasePackVersionsResponseSchema.parse(await response.json()).items
  }
  return { root, runtime, cookie, admin, login, install, list, packs: clinical.diseasePacks, exam: clinical.diseasePackExam }
}
function signedCandidate(manifestChanges: Record<string, unknown> = {}) {
  const keys = generateKeyPairSync('ed25519')
  const artifact = candidate({}, { publisher: 'synthetic-publisher', signingKeyId: 'key-1', ...manifestChanges })
  const files = new Map(artifact.files)
  files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: 'key-1', signature: sign(null, Buffer.from(serializeDiseasePackSigningPayload({ manifest: artifact.manifest, files: artifact.checksums })), keys.privateKey).toString('base64') })))
  const trust = new DiseasePackTrustStore([{ publisher: 'synthetic-publisher', keyId: 'key-1', algorithm: 'Ed25519', publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString() }])
  return { artifact: assembleDiseasePackArtifact(files), trust, keys }
}
async function rejected(response: Response, code: string, status = 422) {
  expect(response.status, await response.clone().text()).toBe(status)
  expect(await response.json()).toMatchObject({ error: { code } })
}

// Each test enters through the real administrator HTTP seam; SQLite/file probes are reserved for fault injection and invariant checks.
describe('W5-3c 正式管理员安装', () => {
  it.each(['published', 'clinician-reviewed'] as const)('已登记审核人的 %s 知识可通过正式安装考卷，未知审核人仍拒绝', async status => {
    const reviewer = { licenseVerified: true as const, reviewerId: 'synthetic-install-reviewer', nameZh: '合成审核人', specialty: 'endocrinology' }
    const base = readDiseasePackDirectory(new URL('../disease-packs/t2dm-renal-care', import.meta.url).pathname)
    const files = new Map(base.files)
    files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, version: '2099.1.0' })))
    const knowledge = { knowledgeSnapshots: base.pack.knowledgeSnapshots!.map(snapshot => ({ ...snapshot,
      claims: snapshot.claims.map(claim => ({ ...claim, status, reviewerId: reviewer.reviewerId })),
      topics: snapshot.topics.map(topic => ({ ...topic, status, reviewerId: reviewer.reviewerId })),
    })) }
    files.set('data/knowledge.json', Buffer.from(JSON.stringify(knowledge)))
    files.set('checksums.json', Buffer.from(JSON.stringify({ files: base.checksums.map(file => ({ ...file, sha256: createHash('sha256').update(files.get(file.path)!).digest('hex') })) })))
    const artifact = assembleDiseasePackArtifact(files)
    const bytes = await archive(artifact)
    const unregistered = await open()
    await rejected(await unregistered.install(bytes), 'PACK_UNVERIFIED_PUBLICATION', 400)
    expect((await unregistered.list()).some(item => item.contentHash === artifact.contentHash)).toBe(false)
    const w = await open(directory(), new DiseasePackTrustStore(), 'sandbox', { registeredClinicianReviewers: [reviewer] })
    const response = await w.install(bytes)
    expect(response.status, await response.clone().text()).toBe(200)
    const installed = adminDiseasePackInstallResponseSchema.parse(await response.json()).version
    expect(installed).toMatchObject({ contentHash: artifact.contentHash, examResult: { passed: true, llmInvocationCount: 0 } })
    expect(w.packs.registry.getEffective(artifact.manifest.id, artifact.manifest.version).pack.knowledgeSnapshots).toEqual(knowledge.knowledgeSnapshots)
  }, 60_000)

  it('无安装行的旧目录版本即使不再是当前项也保留算子锁，冲突在文件发布前拒绝', async () => {
    const legacy = candidate({ version: '1.0.0' })
    const newer = candidate({ version: '2.0.0', operatorId: 'new-double-ldl' })
    const dirs = [legacy, newer].map(artifact => {
      const root = directory()
      for (const [name, bytes] of artifact.files) {
        mkdirSync(dirname(join(root, name)), { recursive: true })
        writeFileSync(join(root, name), bytes)
      }
      return root
    })
    const w = await open(directory(), new DiseasePackTrustStore(), 'sandbox', { diseasePackDirs: dirs })
    expect((await w.list()).some(item => item.packId === legacy.manifest.id)).toBe(false)
    expect(w.packs.registry.getEffective(legacy.manifest.id).pack.manifest.version).toBe('2.0.0')
    const changed = candidate({ version: '3.0.0', source: 'function evaluate() { return JSON.stringify({kind:"quantity",unit:"mmol/L",value:5.2}) }' })
    await rejected(await w.install(await archive(changed)), 'PACK_OPERATOR_VERSION_CONFLICT', 409)
    expect(existsSync(join(w.root, 'disease-pack-artifacts', 'disease-packs', `${changed.contentHash}.tar.gz`))).toBe(false)
    expect(w.packs.registry.hasPack(legacy.manifest.id, changed.manifest.version)).toBe(false)
    expect((await w.list()).some(item => item.packId === legacy.manifest.id)).toBe(false)
    expect((await w.install(await archive(candidate({ version: '3.0.0' })))).status).toBe(200)
    expect(w.packs.registry.getEffective(legacy.manifest.id).pack.manifest.version).toBe('2.0.0')
  }, 60_000)

  it('无 CDS 的门诊切片仍完成真实官方预装，主库不写患者', async () => {
    const w = await open(directory(), new DiseasePackTrustStore(), 'sandbox', {
      assembly: { capabilityScope: 'specialist-lite', enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'outpatient'] },
    })
    expect(w.runtime.moduleHost.ports.has(DISEASE_PACK_EXAM_SCORER_PORT)).toBe(false)
    const installed = await w.list()
    expect(installed).toHaveLength(3)
    for (const version of installed) {
      expect(version).toMatchObject({ trustLevel: 'builtin', examResult: { passed: true, llmInvocationCount: 0, report: { gateVersion: 'artifact-exam-v1', checks: { packCases: 'executed', publicTraps: 'executed' } } } })
    }
    expect(w.runtime.database.driver.prepare("SELECT count(*) AS count FROM fhir_resource WHERE resource_type='Patient'").get()).toEqual({ count: 0 })
  }, 60_000)

  it('尚未启用的安装版本可经 HTTP 按精确版本运行考卷，当前项保持不变', async () => {
    const w = await open()
    const artifact = candidate()
    const before = w.packs.registry.listCatalogSummaries()
    expect((await w.install(await archive(artifact))).status).toBe(200)
    expect(w.packs.registry.hasPack(artifact.manifest.id)).toBe(false)
    const response = await w.runtime.app.request('/api/his/v1/admin/disease-packs/exam/run', {
      method: 'POST', headers: { cookie: w.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': w.admin.practitionerRoleId! },
      body: JSON.stringify({ packId: artifact.manifest.id, packVersion: artifact.manifest.version }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const result = dsapExamRunResponseSchema.parse(await response.json())
    expect(result).toMatchObject({ passed: true, llmInvocationCount: 0, report: { artifacts: [{ packId: artifact.manifest.id, packVersion: artifact.manifest.version, contentHash: artifact.contentHash }] } })
    expect(w.packs.registry.listCatalogSummaries()).toEqual(before)
    expect(w.packs.registry.hasPack(artifact.manifest.id)).toBe(false)
  }, 60_000)

  it('真正切换 Epoch 后原安装回执可经 HTTP 与管理员 CLI 查询，仍隔离操作者及岗位', async () => {
    const w = await open()
    const bytes = await archive(candidate())
    const response = await w.install(bytes, 'epoch-install')
    expect(response.status).toBe(200)
    const installed = adminDiseasePackInstallResponseSchema.parse(await response.json())
    const reset = await w.runtime.app.request(`/api/sim/v1/scenario-runs/${w.admin.scenarioRunId}/actions/reset`, {
      method: 'POST', headers: { cookie: w.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'epoch-reset', 'x-clinmesh-practitioner-role': w.admin.practitionerRoleId! }, body: '{}',
    })
    expect(reset.status, await reset.clone().text()).toBe(200)
    const next = scenarioCommandResponseSchema.parse(await reset.json()).data
    expect(next.epoch).not.toBe(w.admin.epoch)
    expect((await w.runtime.identity.resolveSessionContext(new Headers({ cookie: w.cookie }))).actor.epoch).toBe(next.epoch)
    const path = '/api/his/v1/command-receipts?operationId=admin.disease-packs.install&idempotencyKey=epoch-install'
    const receiptResponse = await w.runtime.app.request(path, { headers: { cookie: w.cookie, 'x-clinmesh-practitioner-role': w.admin.practitionerRoleId! } })
    expect(receiptResponse.status, await receiptResponse.clone().text()).toBe(200)
    const receipt = commandReceiptLookupSchema.parse(await receiptResponse.json())
    expect(receipt.status).toBe('completed')
    expect(commandResponseSchema(adminDiseasePackInstallResponseSchema).parse(receipt.response).data).toEqual(installed)
    const doctor = await w.login('doctor@demo.clinmesh.local')
    const doctorRole = (await w.runtime.identity.resolveSessionContext(new Headers({ cookie: doctor }))).actor.practitionerRoleId!
    expect((await w.runtime.app.request(path, { headers: { cookie: doctor, 'x-clinmesh-practitioner-role': doctorRole } })).status).toBe(403)
    expect(() => w.runtime.commands.readReceipt({ ...w.admin, epoch: next.epoch, practitionerRoleId: doctorRole }, 'admin.disease-packs.install', 'epoch-install', 'workspace')).toThrowError(expect.objectContaining({ code: 'COMMAND_RECEIPT_NOT_FOUND' }))
    expect(() => w.runtime.commands.readReceipt({ ...w.admin, epoch: next.epoch, actorId: 'actor-doctor' }, 'admin.disease-packs.install', 'epoch-install', 'workspace')).toThrowError(expect.objectContaining({ code: 'COMMAND_RECEIPT_NOT_FOUND' }))
    expect(() => w.runtime.commands.readReceipt({ ...w.admin, workspaceId: 'another-workspace' }, 'admin.disease-packs.install', 'epoch-install', 'workspace')).toThrowError(expect.objectContaining({ code: 'COMMAND_RECEIPT_NOT_FOUND' }))
    const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'admin' },
      fetch: async (input, init) => w.runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
      profiles: { load: async () => ({ cookie: w.cookie, serverUrl: 'http://localhost', practitionerRoleId: w.admin.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
    })
    let output = ''
    let errors = ''
    const exit = await runCli(['--output', 'json', 'command', 'receipt', 'get', '--operation-id', 'admin.disease-packs.install', '--idempotency-key', 'epoch-install'], {
      stdout: { write: text => { output += text } }, stderr: { write: text => { errors += text } },
    }, dependencies)
    expect(exit, errors).toBe(0)
    expect(z.object({ ok: z.literal(true), data: commandReceiptLookupSchema }).passthrough().parse(JSON.parse(output)).data).toEqual(receipt)
    expect(adminDiseasePackInstallResponseSchema.parse(await (await w.install(bytes, 'epoch-install')).json())).toEqual(installed)
  }, 60_000)

  it.each(['sandbox', 'live'] as const)('%s 三份官方包预装为不可变内置版本，不写患者或改变临床生效项，重启保持原证据', async world => {
    const w = await open(directory(), new DiseasePackTrustStore(), world)
    const installed = await w.list()
    expect(installed).toHaveLength(3)
    expect(installed.map(item => item.packId).sort()).toEqual(['coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care'])
    const current = w.packs.registry.listCatalogSummaries()
    for (const version of installed) {
      expect(version).toMatchObject({ trustLevel: 'builtin', installedByActorId: null, compatibility: { compatible: true, platformVersion: '0.0.0' }, examResult: { passed: true, llmInvocationCount: 0, report: { gateVersion: 'artifact-exam-v1', checks: { packCases: 'executed', publicTraps: 'executed' } } } })
      const artifact = readDiseasePackArchiveFile(join(w.root, 'disease-pack-artifacts', 'disease-packs', `${version.contentHash}.tar.gz`))
      expect(artifact.contentHash).toBe(version.contentHash)
      expect(artifact.manifest.version).toBe(version.packVersion)
      expect(current.items.find(item => item.id === version.packId)).toMatchObject({ version: version.packVersion, status: 'active', trustLevel: 'builtin' })
      expect(version.compatibility).toMatchObject({ missingOptionalDependencies: expect.arrayContaining([{ kind: 'terminology', id: 'cn-health-loinc-zh-cn', versionRange: '*' }]) })
    }
    expect(w.runtime.database.driver.prepare("SELECT count(*) AS count FROM fhir_resource WHERE resource_type='Patient'").get()).toEqual({ count: 0 })
    await w.runtime.close()
    runtimes.splice(runtimes.indexOf(w.runtime), 1)
    const restarted = await open(w.root, new DiseasePackTrustStore(), world)
    expect(await restarted.list()).toEqual(installed)
    expect(restarted.packs.registry.listCatalogSummaries()).toEqual(current)
  }, 60_000)

  it('live 历史内置版本从持久证据恢复，源码目录撤走后仍保留字节和永久算子锁', async () => {
    const w = await open(directory(), new DiseasePackTrustStore(), 'live', { includeBuiltinDraftDiseasePacks: false })
    const builtins: string[] = []
    const registryFor = (version: string, source?: string) => {
      const root = directory()
      builtins.push(root)
      const artifact = candidate({ version, ...(source === undefined ? {} : { source }) }, { id: 'synthetic-builtin-history' })
      for (const [name, bytes] of artifact.files) {
        const target = join(root, 'disease-packs', 'synthetic-builtin-history', name)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, bytes)
      }
      return new DiseasePackRegistry({ worldMode: 'live', builtinPacksModuleDir: root })
    }
    const serviceFor = (registry: DiseasePackRegistry) => new DiseasePackInstallService({ database: w.runtime.database, commands: w.runtime.commands, registry, exam: { runArtifactExam: runDiseasePackArtifactExam }, artifactRoot: join(w.root, 'disease-pack-artifacts') })
    await serviceFor(registryFor('1.0.0')).preinstallBuiltins()
    await serviceFor(registryFor('2.0.0')).preinstallBuiltins()
    const evidence = await w.list()
    expect(evidence.map(item => item.packVersion)).toEqual(['1.0.0', '2.0.0'])
    await expect(serviceFor(registryFor('3.0.0', 'function evaluate() { return JSON.stringify({kind:"quantity",unit:"mmol/L",value:5.2}) }')).preinstallBuiltins()).rejects.toMatchObject({ code: 'PACK_OPERATOR_VERSION_CONFLICT', status: 409 })
    expect(await w.list()).toEqual(evidence)
    await w.runtime.close()
    runtimes.splice(runtimes.indexOf(w.runtime), 1)
    for (const root of builtins) rmSync(root, { recursive: true, force: true })
    const restored = await open(w.root, new DiseasePackTrustStore(), 'live', { includeBuiltinDraftDiseasePacks: false })
    expect(await restored.list()).toEqual(evidence)
    for (const entry of evidence) {
      expect(restored.packs.registry.getEffective(entry.packId, entry.packVersion)).toMatchObject({ contentHash: entry.contentHash, trustLevel: 'builtin' })
      expect(restored.packs.registry.getArtifact(entry.packId, entry.packVersion).contentHash).toBe(entry.contentHash)
      expect(restored.packs.registry.hasPack(entry.packId)).toBe(false)
    }
  }, 60_000)

  it('已登记的内置当前版本不被新安装或后加载的受信升级目录覆盖', async () => {
    const signed = signedCandidate({ id: 'coronary-cad', version: '2099.0.0', status: 'active' })
    const w = await open(directory(), signed.trust, 'live')
    const original = w.packs.registry.getEffective('coronary-cad')
    expect((await w.install(await archive(signed.artifact))).status).toBe(200)
    expect(w.packs.registry.getEffective('coronary-cad').contentHash).toBe(original.contentHash)
    const root = directory()
    for (const [name, bytes] of signed.artifact.files) {
      const target = join(root, name)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
    }
    await w.runtime.close()
    runtimes.splice(runtimes.indexOf(w.runtime), 1)
    const restarted = await open(w.root, signed.trust, 'live', { diseasePackDirs: [root] })
    expect(restarted.packs.registry.getEffective('coronary-cad')).toMatchObject({ contentHash: original.contentHash, pack: { manifest: { version: original.pack.manifest.version } } })
    expect(restarted.packs.registry.getEffective('coronary-cad', '2099.0.0').contentHash).toBe(signed.artifact.contentHash)
    expect((await restarted.list()).filter(entry => entry.packId === 'coronary-cad')).toHaveLength(2)
  }, 60_000)

  it('安装通过真实算子考卷，版本可查询但不进入当前临床生效集合，并原样恢复回执', async () => {
    const w = await open()
    const artifact = candidate()
    const bytes = await archive(artifact)
    const before = w.packs.registry.listCatalogSummaries()
    const response = await w.install(bytes, 'install-first')
    expect(response.status, await response.clone().text()).toBe(200)
    const receipt = await response.json()
    expect(receipt).toMatchObject({ installed: true, version: {
      packId: 'independent-exam', packVersion: '1.2.3', contentHash: artifact.contentHash, trustLevel: 'dev-unsigned',
      artifactKey: `disease-packs/${artifact.contentHash}.tar.gz`, examResult: { passed: true, llmInvocationCount: 0, report: { checks: { operators: 'executed' }, publicTrapRun: { passedTraps: 8 } } },
    } })
    expect(await w.list()).toEqual(expect.arrayContaining([expect.objectContaining({ packId: 'independent-exam', packVersion: '1.2.3' })]))
    expect(w.packs.registry.listCatalogSummaries()).toEqual(before)
    expect(w.packs.registry.cloneForEvaluation().listCatalogSummaries()).toEqual(before)
    expect(w.packs.registry.getEffective('independent-exam', '1.2.3').contentHash).toBe(artifact.contentHash)
    expect(await (await w.install(bytes, 'install-first')).json()).toEqual(receipt)
  }, 60_000)

  it.each(['sandbox', 'live'] as const)('%s 安装真实受信签名，错误签名与不受信签名均不得降级', async world => {
    const signed = signedCandidate()
    const w = await open(directory(), signed.trust, world)
    const bytes = await archive(signed.artifact)
    const response = await w.install(bytes)
    expect(response.status, await response.clone().text()).toBe(200)
    expect(await response.json()).toMatchObject({ version: { trustLevel: 'trusted-signed', signingKeyId: 'key-1' } })
    const files = new Map(signed.artifact.files)
    files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: 'key-1', signature: Buffer.alloc(64).toString('base64') })))
    await rejected(await w.install(await archive(assembleDiseasePackArtifact(files))), 'PACK_SIGNATURE_INVALID')
    const other = signedCandidate()
    await rejected(await w.install(await archive(other.artifact)), 'PACK_SIGNATURE_INVALID')
    const unsigned = candidate({}, { id: 'unsigned-live-check' })
    if (world === 'live') await rejected(await w.install(await archive(unsigned)), 'PACK_PUBLISHER_UNTRUSTED')
    const builtin = w.packs.registry.getArtifact('familial-hypercholesterolemia')
    const builtinFiles = new Map(builtin.files)
    builtinFiles.set('signature.json', files.get('signature.json')!)
    const invalidBuiltin = assembleDiseasePackArtifact(builtinFiles)
    expect(invalidBuiltin.contentHash).toBe(builtin.contentHash)
    await rejected(await w.install(await archive(invalidBuiltin)), 'PACK_SIGNATURE_INVALID')
    expect(() => w.packs.registry.registerArtifact(invalidBuiltin)).toThrowError(expect.objectContaining({ code: 'PACK_SIGNATURE_INVALID' }))
    expect(() => w.packs.registry.registerInstalledArtifact(invalidBuiltin)).toThrowError(expect.objectContaining({ code: 'PACK_SIGNATURE_INVALID' }))
    expect((await w.list()).filter(row => row.packId === 'independent-exam')).toHaveLength(1)
  }, 60_000)

  it('真实管理员岗位、同源和人类边界在业务处理前生效', async () => {
    const w = await open()
    const bytes = await archive(candidate())
    const doctor = await w.login('doctor@demo.clinmesh.local')
    const doctorRole = (await w.runtime.identity.resolveSessionContext(new Headers({ cookie: doctor }))).actor.practitionerRoleId!
    await rejected(await w.runtime.app.request(installPath, { method: 'POST', headers: { cookie: doctor, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'wrong-role', 'x-clinmesh-practitioner-role': doctorRole }, body: JSON.stringify({ archiveBase64: bytes }) }), 'ROLE_NOT_ALLOWED', 403)
    expect((await w.runtime.app.request(versionsPath, { headers: { cookie: doctor } })).status).toBe(403)
    expect((await w.runtime.app.request(versionsPath)).status).toBe(401)
    expect((await w.install(bytes, 'origin', {}, 'https://untrusted.example')).status).toBe(403)
    expect((await w.list()).filter(row => row.packId === 'independent-exam')).toEqual([])
  }, 60_000)

  it.each(['sandbox', 'live'] as const)('%s 正式安装后旧目录考卷、激活及注册不能改写精确版本和字节', async world => {
    const signed = signedCandidate()
    const files = new Map(signed.artifact.files)
    const manifest = { ...signed.artifact.manifest, titleZh: '同版本的另一份受信内容' }
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
    files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: 'key-1', signature: sign(null, Buffer.from(serializeDiseasePackSigningPayload({ manifest, files: signed.artifact.checksums })), signed.keys.privateKey).toString('base64') })))
    const changed = assembleDiseasePackArtifact(files)
    const root = directory()
    for (const [name, bytes] of changed.files) {
      const path = join(root, 'candidate', name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes)
    }
    const w = await open(directory(), signed.trust, world, { diseasePackDirRoot: root })
    const other = await open(w.root, signed.trust, world)
    expect((await w.install(await archive(signed.artifact))).status).toBe(200)
    const before = w.packs.registry.listCatalogSummaries()
    const versions = await w.list()
    const stored = join(w.root, 'disease-pack-artifacts', 'disease-packs', `${signed.artifact.contentHash}.tar.gz`)
    const bytes = readFileSync(stored)
    for (const path of ['/api/his/v1/admin/disease-packs/exam/run', `/api/his/v1/admin/disease-packs/${manifest.id}/activate`]) {
      await rejected(await w.runtime.app.request(path, { method: 'POST', headers: { cookie: w.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': path, 'x-clinmesh-practitioner-role': w.admin.practitionerRoleId! },
        body: JSON.stringify(path.endsWith('/activate') ? { packDir: 'candidate' } : { packId: manifest.id, packDir: 'candidate' }) }), 'PACK_VERSION_CONTENT_CONFLICT', 409)
      expect(w.packs.registry.listCatalogSummaries()).toEqual(before)
    }
    for (const registry of [w.packs.registry, other.packs.registry]) {
      expect(() => registry.registerArtifact(changed)).toThrowError(expect.objectContaining({ code: 'PACK_VERSION_CONTENT_CONFLICT' }))
      expect(registry.hasPack(manifest.id)).toBe(false)
    }
    expect(new Map([...w.packs.registry.getArtifact(manifest.id, manifest.version).files].map(([path, data]) => [path, Buffer.from(data)])))
      .toEqual(new Map([...signed.artifact.files].map(([path, data]) => [path, Buffer.from(data)])))
    w.packs.registry.activatePack(manifest.id, { packVersion: manifest.version })
    const current = w.packs.registry.getEffective(manifest.id)
    expect(() => w.packs.registry.loadDirectory(join(root, 'candidate'))).toThrowError(expect.objectContaining({ code: 'PACK_VERSION_CONTENT_CONFLICT' }))
    expect(w.packs.registry.getEffective(manifest.id)).toEqual(current)
    expect(w.packs.registry.getArtifact(manifest.id, manifest.version).contentHash).toBe(signed.artifact.contentHash)
    expect(await w.list()).toEqual(versions)
    expect(readFileSync(stored)).toEqual(bytes)
  }, 60_000)

  it.each(['default', 'internal-testing'] as const)('%s 指南许可策略决定必需与可选发行依赖的实际可用性', async policy => {
    const root = directory()
    const guidelineDatabasePath = join(root, 'guidelines.sqlite')
    const corpus = new GuidelineCorpus({ databasePath: guidelineDatabasePath })
    const releaseId = 'synthetic-guidelines-unverified'
    const document = { ...syntheticGuidelineDocument, source: { ...syntheticGuidelineDocument.source,
      license: { ...syntheticGuidelineDocument.source.license, usage: 'unverified' as const },
      distribution: { packageId: 'synthetic-guidelines', releaseId, textStatus: 'verified' as const, verificationRecord: 'synthetic-verification' },
    }, passages: [{ locator: 'PDF 物理第 1 页', text: 'Synthetic guideline original text.' }] }
    try {
      corpus.importDocument(document)
      const w = await open(root, new DiseasePackTrustStore(), 'sandbox', { guidelineDatabasePath, guidelineDeploymentPolicy: policy })
      const dependency = { id: releaseId, versionRange: '*' }
      const required = await w.install(await archive(candidate({}, { referenceDataDependencies: [dependency] })))
      if (policy === 'default') {
        expect(corpus.readReferences([{ sourceId: document.source.id, version: document.source.version, sha256: document.source.sha256, page: 1 }]).missing).toEqual([{ sourceId: document.source.id, page: 1, reason: 'source-unavailable' }])
        await rejected(required, 'PACK_INCOMPATIBLE')
        expect((await w.list()).filter(item => item.packId === 'independent-exam')).toEqual([])
      } else {
        expect(required.status, await required.clone().text()).toBe(200)
      }
      const optional = await w.install(await archive(candidate({}, { id: 'optional-guideline', referenceDataDependencies: [{ ...dependency, optional: true }] })))
      expect(optional.status, await optional.clone().text()).toBe(200)
      const compatibility = adminDiseasePackInstallResponseSchema.parse(await optional.json()).version.compatibility
      expect(compatibility.referenceDataDependencies).toEqual(policy === 'default' ? [] : [{ id: releaseId, version: releaseId, releaseId }])
      expect(compatibility.missingOptionalDependencies).toEqual(policy === 'default' ? [{ kind: 'reference-data', ...dependency }] : [])
      expect((await w.list()).find(item => item.packId === 'optional-guideline')?.compatibility).toEqual(compatibility)
    } finally { corpus.close() }
  }, 60_000)

  it('两个真实数据库连接并发安装冲突版本时只有一个内容身份获准登记', async () => {
    const first = await open()
    const second = await open(first.root)
    const original = candidate()
    const changed = candidate({}, { titleZh: '并发的另一份内容' })
    const responses = await Promise.all([first.install(await archive(original), 'connection-a'), second.install(await archive(changed), 'connection-b')])
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    const listed = (await first.list()).filter(row => row.packId === original.manifest.id)
    expect(listed).toHaveLength(1)
    expect((await second.list()).filter(row => row.packId === original.manifest.id)).toEqual(listed)
  }, 60_000)

  it('同版本内容与跨历史算子实现不可改写，重启后历史明确版本保留且默认项不变', async () => {
    const w = await open()
    const first = candidate()
    expect((await w.install(await archive(first))).status).toBe(200)
    const second = candidate({ version: '2.0.0' })
    expect((await w.install(await archive(second))).status).toBe(200)
    await rejected(await w.install(await archive(candidate({}, { titleZh: '同版本异内容' }))), 'PACK_VERSION_CONTENT_CONFLICT', 409)
    const changed = candidate({ version: '3.0.0', source: 'function evaluate() { return JSON.stringify({kind:"quantity",unit:"mmol/L",value:5.2}) }' })
    await rejected(await w.install(await archive(changed)), 'PACK_OPERATOR_VERSION_CONFLICT', 409)
    await w.runtime.close()
    runtimes.splice(runtimes.indexOf(w.runtime), 1)
    const rebooted = await open(w.root)
    expect((await rebooted.list()).filter(row => row.packId === first.manifest.id).map(row => row.packVersion)).toEqual(['1.2.3', '2.0.0'])
    expect(rebooted.packs.registry.getEffective(first.manifest.id, '1.2.3').contentHash).toBe(first.contentHash)
    expect(rebooted.packs.registry.getEffective(first.manifest.id, '2.0.0').contentHash).toBe(second.contentHash)
    expect(rebooted.packs.registry.hasPack(first.manifest.id)).toBe(false)
    await rejected(await rebooted.install(await archive(changed)), 'PACK_OPERATOR_VERSION_CONFLICT', 409)
  }, 60_000)

  it('并发同键只登记一次，归档移走或当前兼容条件变化后优先恢复原回执', async () => {
    const w = await open()
    const artifact = candidate()
    const bytes = await archive(artifact)
    const responses = await Promise.all([w.install(bytes, 'concurrent'), w.install(bytes, 'concurrent')])
    for (const response of responses) expect(response.status, await response.clone().text()).toBe(200)
    const first: unknown = await responses[0]!.json()
    expect(await responses[1]!.json()).toEqual(first)
    expect((await w.list()).filter(row => row.packId === artifact.manifest.id)).toHaveLength(1)
    const path = join(w.root, 'disease-pack-artifacts', 'disease-packs', `${artifact.contentHash}.tar.gz`)
    renameSync(path, `${path}.moved`)
    expect(await (await w.install(bytes, 'concurrent')).json()).toEqual(first)
    renameSync(`${path}.moved`, path)
    w.runtime.database.driver.exec("UPDATE scenario_run SET status='completed'")
    expect(await (await w.install(bytes, 'concurrent')).json()).toEqual(first)
  }, 60_000)

  it('staging、原子发布和数据库提交失败都不登记，残留未登记文件不会被发现且同键可续跑', async () => {
    const w = await open()
    const artifact = candidate()
    const bytes = await archive(artifact)
    const storeRoot = join(w.root, 'disease-pack-artifacts')
    renameSync(storeRoot, `${storeRoot}.saved`)
    writeFileSync(storeRoot, '阻断 staging')
    expect((await w.install(bytes, 'fault-retry')).status).toBe(500)
    expect((await w.list()).filter(row => row.packId === artifact.manifest.id)).toEqual([])
    rmSync(storeRoot)
    renameSync(`${storeRoot}.saved`, storeRoot)
    const target = join(storeRoot, 'disease-packs', `${artifact.contentHash}.tar.gz`)
    mkdirSync(target, { recursive: true })
    expect((await w.install(bytes, 'fault-retry')).status).toBe(422)
    expect((await w.list()).filter(row => row.packId === artifact.manifest.id)).toEqual([])
    rmSync(target, { recursive: true })
    w.runtime.database.driver.exec(`CREATE TRIGGER fail_install_receipt BEFORE INSERT ON command_receipt WHEN NEW.operation='admin.disease-packs.install' BEGIN SELECT RAISE(ABORT,'synthetic-commit-failure'); END;`)
    expect((await w.install(bytes, 'fault-retry')).status).toBe(500)
    expect(readFileSync(target).length).toBeGreaterThan(0)
    expect((await w.list()).filter(row => row.packId === artifact.manifest.id)).toEqual([])
    expect(w.packs.registry.hasPack(artifact.manifest.id, artifact.manifest.version)).toBe(false)
    w.runtime.database.driver.exec('DROP TRIGGER fail_install_receipt')
    const saved = readFileSync(target)
    expect((await w.install(bytes, 'fault-retry')).status).toBe(200)
    expect(readFileSync(target)).toEqual(saved)
  }, 60_000)

  it('启动拒绝缺件或损坏的历史制品，不回退到另一个版本', async () => {
    const w = await open()
    const first = candidate()
    expect((await w.install(await archive(first))).status).toBe(200)
    expect((await w.install(await archive(candidate({ version: '2.0.0' })))).status).toBe(200)
    await w.runtime.close()
    runtimes.splice(runtimes.indexOf(w.runtime), 1)
    const path = join(w.root, 'disease-pack-artifacts', 'disease-packs', `${first.contentHash}.tar.gz`)
    renameSync(path, `${path}.moved`)
    await expect(open(w.root)).rejects.toThrow()
    copyFileSync(`${path}.moved`, path)
    writeFileSync(path, '损坏的历史字节')
    await expect(open(w.root)).rejects.toThrow()
    rmSync(path)
    renameSync(`${path}.moved`, path)
    const restored = await open(w.root)
    expect((await restored.list()).filter(row => row.packId === first.manifest.id)).toHaveLength(2)
  }, 60_000)

  it('真实管理员 CLI 从受限 JSON 文件安装大于 1 MiB 的归档编码并查询版本', async () => {
    const w = await open()
    const artifact = candidate()
    const small = Buffer.from(await archive(artifact), 'base64')
    const header = Buffer.from(small.subarray(0, 10))
    header[3] = header[3]! | 0x10
    const bytes = Buffer.concat([header, Buffer.alloc(1100 * 1024, 97), Buffer.from([0]), small.subarray(10)]).toString('base64')
    writeFileSync(join(w.root, 'install.json'), JSON.stringify({ archiveBase64: bytes }))
    const runtimeFetch: typeof globalThis.fetch = async (input, init) => w.runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init))
    const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'admin' }, fetch: runtimeFetch,
      profiles: { load: async () => ({ cookie: w.cookie, serverUrl: 'http://localhost', practitionerRoleId: w.admin.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
    })
    const run = async (args: readonly string[]) => {
      let output = ''
      let errors = ''
      const exit = await runCli(args, { stdout: { write: text => { output += text } }, stderr: { write: text => { errors += text } } }, { ...dependencies, cwd: w.root })
      expect(exit, errors).toBe(0)
      return JSON.parse(output) as unknown
    }
    expect(z.object({ ok: z.literal(true), data: adminDiseasePackInstallResponseSchema }).passthrough().parse(await run(['--output', 'json', 'admin', 'disease-packs', 'install', '--input', '@install.json', '--idempotency-key', 'cli-install', '--yes']))).toMatchObject({ ok: true, data: { installed: true, version: { contentHash: artifact.contentHash } } })
    expect(z.object({ ok: z.literal(true), data: adminDiseasePackVersionsResponseSchema }).passthrough().parse(await run(['--output', 'json', 'admin', 'disease-packs', 'versions', 'list', '--pack-id', artifact.manifest.id]))).toMatchObject({ ok: true, data: { items: [{ contentHash: artifact.contentHash }] } })
  }, 60_000)

  it('工作区隔离查询允许同内容登记，跨工作区不能改同版本内容或历史算子实现', async () => {
    const w = await open()
    const first = candidate()
    const bytes = await archive(first)
    expect((await w.install(bytes)).status).toBe(200)
    const other = { ...w.admin, workspaceId: 'workspace-other-841', epoch: 'epoch-other-841', scenarioRunId: 'run-other-841' }
    new WorkspaceRepository(w.runtime.database).install({ ...other, workspaceName: '合成第二工作区', scenarioId: 'synthetic-841' })
    w.runtime.database.driver.prepare("INSERT INTO workspace_actor (workspace_id,actor_id,kind,status,created_at) VALUES (?,?,'human','active',?)").run(other.workspaceId, other.actorId, '2026-12-10T00:00:00.000Z')
    const service = new DiseasePackInstallService({ database: w.runtime.database, commands: w.runtime.commands, registry: w.packs.registry,
      exam: w.exam, artifactRoot: join(w.root, 'disease-pack-artifacts'), referenceData: w.runtime.referenceData })
    expect(service.list(other, {}).items).toEqual([])
    await expect(service.install(other, { archiveBase64: await archive(candidate({}, { titleZh: '工作区绕过' })) }, 'other-conflict')).rejects.toMatchObject({ code: 'PACK_VERSION_CONTENT_CONFLICT', status: 409 })
    await expect(service.install(other, { archiveBase64: await archive(candidate({ version: '3.0.0', source: 'function evaluate() { return "{}" }' })) }, 'other-operator')).rejects.toMatchObject({ code: 'PACK_OPERATOR_VERSION_CONFLICT', status: 409 })
    await service.install(other, { archiveBase64: bytes }, 'other-same')
    expect(service.list(other, {}).items).toHaveLength(1)
    expect((await w.list()).filter(row => row.packId === first.manifest.id)).toHaveLength(1)
  }, 60_000)

  it('原始包和目录注入不能伪造 live 内置信任，旧考卷和激活入口也拒绝未受信包', async () => {
    const w = await open(directory(), new DiseasePackTrustStore(), 'live')
    const artifact = candidate()
    await rejected(await w.install(await archive(signedCandidate().artifact)), 'PACK_PUBLISHER_UNTRUSTED')
    expect(() => w.packs.registry.registerRawPack(artifact.pack, { trustLevel: 'builtin' })).toThrowError(expect.objectContaining({ code: 'PACK_PUBLISHER_UNTRUSTED' }))
    expect(() => w.packs.registry.registerArtifact({ ...artifact, trustLevel: 'builtin' })).toThrowError(expect.objectContaining({ code: 'PACK_PUBLISHER_UNTRUSTED' }))
    const root = directory()
    const candidateDir = join(root, 'candidate')
    for (const [name, content] of artifact.files) { mkdirSync(dirname(join(candidateDir, name)), { recursive: true }); writeFileSync(join(candidateDir, name), content) }
    const liveRegistry = new DiseasePackRegistry({ worldMode: 'live', packDirs: [] })
    expect(() => liveRegistry.loadDirectory(candidateDir, { trustLevel: 'builtin' })).toThrowError(expect.objectContaining({ code: 'PACK_PUBLISHER_UNTRUSTED' }))
    await w.runtime.close()
    runtimes.splice(runtimes.indexOf(w.runtime), 1)
    const rebooted = await open(w.root, new DiseasePackTrustStore(), 'live', { diseasePackDirRoot: root })
    for (const path of ['/api/his/v1/admin/disease-packs/exam/run', '/api/his/v1/admin/disease-packs/independent-exam/activate']) {
      await rejected(await rebooted.runtime.app.request(path, { method: 'POST', headers: { cookie: rebooted.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'old-entry', 'x-clinmesh-practitioner-role': rebooted.admin.practitionerRoleId! }, body: JSON.stringify(path.endsWith('/activate') ? { packDir: 'candidate' } : { packDir: 'candidate', packId: 'independent-exam' }) }), 'PACK_PUBLISHER_UNTRUSTED')
    }
  }, 60_000)

  it('数据库与制品共同恢复后，查询证据、状态哈希、外键和历史字节一致', async () => {
    const w = await open()
    const artifact = candidate()
    expect((await w.install(await archive(artifact))).status).toBe(200)
    const items = await w.list()
    const before = canonicalStateHash(w.runtime.database)
    const backup = join(w.root, 'backup.sqlite')
    const snapshot = await backupDatabase(w.runtime.database, backup)
    expect(snapshot.canonicalStateHash).toBe(before)
    const target = directory()
    expect(await restoreDatabase({ authorityDatabasePath: w.runtime.database.databasePath, backupPath: backup, destinationPath: join(target, 'main.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
    const restoredDatabase = openClinMeshDatabase({ databasePath: join(target, 'main.sqlite'), busyTimeoutMs: 5000 })
    try { expect(canonicalStateHash(restoredDatabase)).toBe(before); expect(restoredDatabase.driver.pragma('foreign_key_check')).toEqual([]) } finally { restoredDatabase.close() }
    cpSync(join(w.root, 'disease-pack-artifacts'), join(target, 'disease-pack-artifacts'), { recursive: true })
    const restored = await open(target)
    expect(await restored.list()).toEqual(items)
    expect(restored.runtime.database.driver.pragma('foreign_key_check')).toEqual([])
    expect(restored.packs.registry.getArtifact(artifact.manifest.id, artifact.manifest.version).contentHash).toBe(artifact.contentHash)
  }, 60_000)

  it('已安装依赖支持不透明版号精确匹配，参考种子仅满足它自身的显式发行标识', async () => {
    const w = await open()
    const dependency = candidate({ version: '2026-12-11.r1' }, { id: 'synthetic-dependency' })
    expect((await w.install(await archive(dependency))).status).toBe(200)
    const release = w.runtime.referenceData.current()
    const source = release.sources[0]!
    const artifact = candidate({}, {
      dependencies: [{ packId: dependency.manifest.id, minVersion: dependency.manifest.version }],
      terminologyDependencies: [{ id: source.sourceId, versionRange: source.upstreamVersion }],
      referenceDataDependencies: [{ id: release.releaseId, versionRange: release.releaseId }],
    })
    const response = await w.install(await archive(artifact))
    expect(response.status, await response.clone().text()).toBe(200)
    expect(await response.json()).toMatchObject({ version: { compatibility: { compatible: true,
      packDependencies: [{ packId: dependency.manifest.id, version: dependency.manifest.version, contentHash: dependency.contentHash }],
      terminologyDependencies: [{ id: source.sourceId, version: source.upstreamVersion, releaseId: release.releaseId }],
      referenceDataDependencies: [{ id: release.releaseId, version: release.releaseId, releaseId: release.releaseId }],
    } } })
  }, 60_000)

  it.each(['sandbox', 'live'] as const)('%s 可选资料缺失如实记入安装和版本查询，必需资料缺失仍拒绝', async world => {
    const dependencies = {
      terminologyDependencies: [{ id: 'cn-health-loinc-zh-cn', versionRange: '*', optional: true }],
      referenceDataDependencies: [{ id: 'unavailable-reference-release', versionRange: '2026.r1', optional: true }],
    }
    const signed = signedCandidate(dependencies)
    const w = await open(directory(), signed.trust, world)
    const response = await w.install(await archive(signed.artifact))
    expect(response.status, await response.clone().text()).toBe(200)
    const expected = [
      { kind: 'terminology', id: 'cn-health-loinc-zh-cn', versionRange: '*' },
      { kind: 'reference-data', id: 'unavailable-reference-release', versionRange: '2026.r1' },
    ]
    expect(await response.json()).toMatchObject({ version: { compatibility: { compatible: true, terminologyDependencies: [], referenceDataDependencies: [], missingOptionalDependencies: expected } } })
    expect(await w.list()).toEqual(expect.arrayContaining([expect.objectContaining({ packId: signed.artifact.manifest.id, compatibility: expect.objectContaining({ missingOptionalDependencies: expected }) })]))
    const files = new Map(signed.artifact.files)
    const manifest = { ...signed.artifact.manifest, id: 'required-reference', terminologyDependencies: [{ id: 'cn-health-loinc-zh-cn', versionRange: '*', optional: false }] }
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
    files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: 'key-1', signature: sign(null, Buffer.from(serializeDiseasePackSigningPayload({ manifest, files: signed.artifact.checksums })), signed.keys.privateKey).toString('base64') })))
    await rejected(await w.install(await archive(assembleDiseasePackArtifact(files))), 'PACK_INCOMPATIBLE')
  }, 60_000)

  it('实际发行版和包依赖不足、考卷失败、编码/归档非法及客户端信任伪造均不登记', async () => {
    const w = await open()
    for (const changes of [
      { platformVersionRange: '>=1.0.0' },
      { dependencies: [{ packId: 'missing-package', minVersion: '1.0.0' }] },
      { terminologyDependencies: [{ id: 'loinc', versionRange: '>=2.77' }] },
      { referenceDataDependencies: [{ id: 'clinmesh-cn-health-2026-09-15.r1', versionRange: '*' }] },
    ]) await rejected(await w.install(await archive(candidate({}, changes))), 'PACK_INCOMPATIBLE')
    await rejected(await w.install(await archive(candidate({ expectedValue: 99 }))), 'PACK_EXAM_FAILED')
    await rejected(await w.install('aGVsbG8='), 'PACK_ARCHIVE_REJECTED')
    await rejected(await w.install('AB=='), 'PACK_ARCHIVE_REJECTED')
    await rejected(await w.install(await archive(candidate()), 'forged', { trustLevel: 'builtin' }), 'INVALID_INPUT', 400)
    expect((await w.list()).filter(row => row.packId === 'independent-exam')).toEqual([])
  }, 60_000)
})
