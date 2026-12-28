import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { dsapExamRunResponseSchema } from '../../packages/contracts/src/disease-pack-exam.ts'
import { apiErrorSchema } from '../../packages/contracts/src/his.ts'
import { activeHisOperationsResponseSchema } from '../../packages/contracts/src/his-operations.ts'
import { serializeDiseasePackSigningPayload } from '../../packages/core/src/disease-pack.ts'
import { OFFLINE_RUNTIME_ASSET_PATHS } from '../../apps/server/src/runtime-asset-paths.ts'
import { diseasePackManifestSchema } from '../../packages/contracts/src/disease-pack.ts'

export const ALLOWED_ISOLATED_DEPENDENCY_SRC_PREFIXES = [
  'google-auth-library/build/src/',
  'gaxios/build/cjs/src/',
  'gcp-metadata/build/src/',
  'google-logging-utils/build/src/',
  'ecdsa-sig-formatter/src/',
] as const

export function buildForbiddenExamReadPreload(
  isolatedDir: string,
  errorCode: 'FORBIDDEN_EXAM_READ' | 'FORBIDDEN_INSTALL_READ',
): string {
  const allowedNodeModulesRoot = realpathSync(join(isolatedDir, 'node_modules'))
  const allowedPrefixes = ALLOWED_ISOLATED_DEPENDENCY_SRC_PREFIXES.map(prefix =>
    `${join(allowedNodeModulesRoot, ...prefix.split('/').filter(Boolean)).replaceAll('\\', '/')}/`,
  )
  return `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
const allowedPrefixes = ${JSON.stringify(allowedPrefixes)};
const normalizeTarget = (input) => {
  if (typeof input === 'number') return null;
  let raw;
  if (input instanceof URL) raw = fileURLToPath(input);
  else if (Buffer.isBuffer(input)) raw = input.toString('utf8');
  else raw = String(input);
  if (raw.startsWith('file://')) raw = fileURLToPath(raw);
  let resolved = resolvePath(raw);
  try { resolved = fs.realpathSync(resolved); } catch {}
  return resolved.replaceAll('\\\\', '/');
};
const isAllowedDependencySrc = (normalized) => allowedPrefixes.some(prefix => normalized.startsWith(prefix));
const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  const normalized = normalizeTarget(path);
  if (normalized !== null) {
    const forbiddenSpecial = /(?:\\/\\.git\\/|dsap-golden-baseline|case-simulation\\/domain)/.test(normalized);
    const forbiddenSrc = /\\/src\\//.test(normalized) && !isAllowedDependencySrc(normalized);
    if (forbiddenSpecial || forbiddenSrc) throw new Error(${JSON.stringify(`${errorCode}:`)} + normalized);
  }
  return read.call(this, path, ...args);
};
syncBuiltinESMExports();
`
}

export function verifyBuiltDiseasePackExam(rootDir: string): void {
  const dist = resolve(rootDir, 'apps/server/dist')
  if (!existsSync(join(dist, 'disease-pack-exam.js'))) throw new Error('缺少生产制品考卷入口 disease-pack-exam.js')
  const isolated = mkdtempSync(join(tmpdir(), 'clinmesh-artifact-exam-'))
  try {
    const targetDist = join(isolated, 'dist')
    mkdirSync(targetDist)
    for (const name of readdirSync(dist)) {
      if (name.endsWith('.js') || ['assets', 'drizzle', 'quickjs.wasm', 'disease-packs'].includes(name)) {
        cpSync(join(dist, name), join(targetDist, name), { recursive: true, dereference: true })
      }
    }
    cpSync(join(dist, 'data/hospital-packs'), join(targetDist, 'data/hospital-packs'), { recursive: true })
    const serverRequire = createRequire(resolve(rootDir, 'apps/server/package.json'))
    const copied = new Set<string>()
    const copyDependency = (name: string, from: NodeRequire) => {
      if (copied.has(name)) return
      copied.add(name)
      let manifestPath: string
      try { manifestPath = from.resolve(`${name}/package.json`) } catch {
        const candidate = (from.resolve.paths(name) ?? []).map(path => join(path, name, 'package.json')).find(path => existsSync(path))
        if (candidate === undefined) throw new Error(`缺少生产依赖 ${name}`)
        manifestPath = realpathSync(candidate)
      }
      const packageDir = dirname(manifestPath)
      const target = join(isolated, 'node_modules', name)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(packageDir, target, { recursive: true, dereference: true })
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: Record<string, string> }
      for (const dependency of Object.keys(manifest.dependencies ?? {})) copyDependency(dependency, createRequire(manifestPath))
    }
    copyDependency('better-sqlite3', serverRequire)
    copyDependency('quickjs-wasi', serverRequire)
    copyDependency('@earendil-works/pi-ai', serverRequire)
    copyDependency('undici', serverRequire)
    copyDependency('pino', serverRequire)
    copyDependency('ws', serverRequire)
    copyDependency('@cornerstonejs/codec-openjpeg', serverRequire)
    copyDependency('pdfjs-dist', serverRequire)

    const fixture = join(isolated, 'candidate')
    mkdirSync(join(fixture, 'data'), { recursive: true })
    mkdirSync(join(fixture, 'operators'))
    const sha = (content: string) => createHash('sha256').update(content).digest('hex')
    const source = `function evaluate(json) { const input = JSON.parse(json); const fact = input.facts.find(f => f.itemCode.code === '13457-7'); return JSON.stringify(fact ? {kind:'quantity',unit:'mmol/L',value:fact.value.normalizedValue.value * 2} : {kind:'unavailable',reason:'insufficient-input'}); }`
    const manifest = {
      formatVersion: 2, id: 'isolated-exam', version: '1.0.0', publisher: 'synthetic', signingKeyId: null,
      platformVersionRange: '>=0.0.0 <2.0.0', dependencies: [], referenceDataDependencies: [], terminologyDependencies: [],
      packType: 'recognition', specialty: 'synthetic', status: 'draft', titleZh: '纯合成产物考卷', titleEn: 'Synthetic Artifact Exam', supportedTasks: ['synthetic-exam'],
      operators: [{ id: 'double', version: 1, entryFile: 'operators/double.js', sha256: sha(source), inputCategories: ['laboratory'], maxInputFacts: 10, outputKind: 'quantity', params: [] }],
    }
    const sections: Record<string, string> = {
      'operators/double.js': source,
      'data/clinical.json': JSON.stringify({ toolPolicy: { allowedTools: [], forbiddenActions: [] } }),
      'data/triggers.json': JSON.stringify({ triggers: [{ id: 'ldl', condition: { kind: 'fact', category: 'laboratory', itemCodes: ['13457-7'], presence: 'present', requireEligible: true } }] }),
      'data/recognition-card.json': JSON.stringify({ recognitionCard: { id: 'synthetic-card', titleZh: '合成', summaryZh: '合成', escalationGuidanceZh: '合成' } }),
      'data/exam-suite.json': JSON.stringify({ examSuite: { passThreshold: 1, cases: [{ caseId: 'double-positive', titleZh: '合成数值翻倍', sourceCaseId: 'independent-not-in-repository', expectedActive: true,
        facts: [{ category: 'laboratory', code: '13457-7', display: 'LDL-C', value: 2.6, unit: 'mmol/L' }],
        operatorChecks: [{ operatorId: 'double', operatorVersion: 1, expected: { kind: 'quantity', unit: 'mmol/L', value: 5.2 } }],
      }] } }),
    }
    const publishFixture = () => {
      writeFileSync(join(fixture, 'manifest.json'), JSON.stringify(manifest))
      for (const [name, content] of Object.entries(sections)) writeFileSync(join(fixture, name), content)
      writeFileSync(join(fixture, 'checksums.json'), JSON.stringify({ files: Object.entries(sections).map(([path, content]) => ({ path, sha256: sha(content) })) }))
    }
    const preload = join(isolated, 'forbid-source.mjs')
    writeFileSync(preload, buildForbiddenExamReadPreload(isolated, 'FORBIDDEN_EXAM_READ'))
    const runProcess = (expectedExit: number) => {
      publishFixture()
      const processResult = spawnSync(process.execPath, ['--import', preload, join(targetDist, 'disease-pack-exam.js'), fixture, '2026-12-10T08:00:00Z'], { cwd: isolated, encoding: 'utf8', timeout: 30_000, env: { ...process.env, NODE_PATH: '' } })
      if (processResult.error !== undefined || processResult.status !== expectedExit) throw new Error(`无源码制品考卷退出异常：${processResult.error?.message ?? processResult.status}\n${processResult.stdout}\n${processResult.stderr}`)
      return processResult
    }
    const run = (expectedExit: number) => dsapExamRunResponseSchema.parse(JSON.parse(runProcess(expectedExit).stdout))
    const response = run(0)
    if (!response.passed || response.llmInvocationCount !== 0 || response.report.publicTrapRun.passedTraps !== 8 || response.report.migrationDiffCount !== null || response.report.checks?.operators !== 'executed' || response.report.checks.frozenBaseline !== 'not-run') throw new Error('无源码制品报告缺少真实算子、公共陷阱或诚实的仓库检查状态')
    const key = generateKeyPairSync('ed25519')
    const signedManifest = { ...manifest, signingKeyId: 'artifact-rotation-1' }
    const checksums = Object.entries(sections).map(([path, content]) => ({ path, sha256: sha(content) }))
    const payload = serializeDiseasePackSigningPayload({ manifest: diseasePackManifestSchema.parse(signedManifest), files: checksums })
    writeFileSync(join(fixture, 'manifest.json'), JSON.stringify(signedManifest))
    writeFileSync(join(fixture, 'signature.json'), JSON.stringify({ algorithm: 'Ed25519', keyId: 'artifact-rotation-1', signature: sign(null, Buffer.from(payload), key.privateKey).toString('base64') }))
    const trust = [{ publisher: manifest.publisher, keyId: 'artifact-rotation-1', algorithm: 'Ed25519', publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]
    const verifyScript = join(isolated, 'verify-signature.mjs')
    writeFileSync(verifyScript, `import {readFileSync} from 'node:fs'; import {DiseasePackTrustStore,verifyDiseasePackSignature} from './dist/disease-pack-verifier.js';
const paths = ${JSON.stringify(['manifest.json', 'checksums.json', 'signature.json', ...Object.keys(sections)])};
const files = new Map(paths.map(path => [path, readFileSync(new URL('./candidate/' + path, import.meta.url))]));
const result = verifyDiseasePackSignature({files},new DiseasePackTrustStore(${JSON.stringify(trust)}));
if(result.status !== 'trusted-signed' || result.keyId !== 'artifact-rotation-1') throw new Error('production signature verification failed');
files.set('operators/double.js',Buffer.from('function evaluate() {}'));
let rejected=false; try {verifyDiseasePackSignature({files},new DiseasePackTrustStore(${JSON.stringify(trust)}))} catch(error) {if(error.code !== 'PACK_SIGNATURE_INVALID') throw error; rejected=true}
if(!rejected) throw new Error('production verifier accepted tampering');`)
    const signatureResult = spawnSync(process.execPath, [verifyScript], { cwd: isolated, encoding: 'utf8', timeout: 30_000, env: { ...process.env, NODE_PATH: '' } })
    if (signatureResult.error !== undefined || signatureResult.status !== 0) throw new Error(`独立生产验签失败：${signatureResult.error?.message ?? signatureResult.status}\n${signatureResult.stdout}\n${signatureResult.stderr}`)
    copyDependency('tar', serverRequire)
    const installScript = join(isolated, 'install-admin.mjs')
    writeFileSync(installScript, `import fs, {readFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {create as createTar} from 'tar';
import {createClinMeshRuntime} from './dist/runtime.js';
import {runLiveInitCli} from './dist/live-init-cli.js';
import {DiseasePackTrustStore} from './dist/disease-pack-verifier.js';
const password='Synthetic-Production-Password-841!';
const databasePath=new URL('./live.sqlite',import.meta.url).pathname;
await runLiveInitCli(['--database',databasePath,'--admin-email','admin@synthetic.example','--admin-name','合成产物管理员'],{}, {readPassword:async()=>password});
const blockedDevRoot=new URL('./forbidden-dev-root',import.meta.url).pathname;
let devReads=0;
for(const name of ['lstatSync','realpathSync','readdirSync','openSync','readFileSync']){const original=fs[name];fs[name]=function(path,...args){if(String(path).startsWith(blockedDevRoot)){devReads+=1;throw new Error('FORBIDDEN_DEV_RELOAD_READ')}return original.call(this,path,...args)}}
syncBuiltinESMExports();
const devOptions={isDevelopmentMode:true,diseasePackDevDirectories:{root:blockedDevRoot,directories:{candidate:'candidate'}}};
const checkReload=async(runtime,email)=>{
const login=await runtime.app.request('/api/auth/sign-in/email',{method:'POST',headers:{origin:'http://localhost','content-type':'application/json'},body:JSON.stringify({email,password})});
if(login.status!==200)throw new Error('production admin login failed: '+login.status);
const cookie=login.headers.get('set-cookie').split(';')[0];
const context=await runtime.identity.resolveSessionContext(new Headers({cookie}));
const {practitionerRoleId}=context.actor;
const world=runtime.worldMode;
const response=await runtime.app.request('/api/his/v1/admin/disease-packs/dev-reload',{method:'POST',headers:{cookie,origin:'http://localhost','content-type':'application/json','idempotency-key':'production-reload-843','x-clinmesh-practitioner-role':practitionerRoleId},body:JSON.stringify({directoryKey:'candidate'})});
const discovery=await runtime.app.request('/api/his/v1/operations',{headers:{cookie}});
if(response.status!==403||discovery.status!==200||devReads!==0)throw new Error('production dev-reload gate failed: '+world);
fs.writeFileSync(world+'.json',JSON.stringify({denial:await response.json(),discovery:await discovery.json()}));
if(runtime.database.driver.prepare("SELECT count(*) AS count FROM command_receipt WHERE operation='admin.disease-packs.dev-reload'").get().count!==0)throw new Error('production dev-reload created a receipt');
return {cookie,context};
};
const runtime=await createClinMeshRuntime({...devOptions,databasePath,authBaseUrl:'http://localhost',authSecret:'synthetic-production-auth-secret-841',cursorSecret:'synthetic-production-cursor-secret-841',trustedOrigins:['http://localhost'],migrationMode:'verify',skipStartupExamVerification:true,diseasePackTrustStore:new DiseasePackTrustStore(${JSON.stringify(trust)}),assembly:{worldMode:'live',capabilityScope:'specialist-lite',enabledModules:['identity','hospital-catalog','data-governance','clinical-evidence','cds']},chatCompletionsProvider:{completeJson:async()=>{throw new Error('FORBIDDEN_MODEL_CALL')}}});
try {
const {cookie,context}=await checkReload(runtime,'admin@synthetic.example');
const builtinResponse=await runtime.app.request('/api/his/v1/admin/disease-packs/versions',{headers:{cookie}});
const preinstalled=await builtinResponse.json();
if(builtinResponse.status!==200||preinstalled.items.length!==3||preinstalled.items.some(item=>item.trustLevel!=='builtin'||item.installedByActorId!==null||!item.examResult.passed||!Array.isArray(item.compatibility.missingOptionalDependencies)))throw new Error('production builtin preinstall evidence missing');
for(const item of preinstalled.items)if(readFileSync(new URL('./disease-pack-artifacts/'+item.artifactKey,import.meta.url)).length===0)throw new Error('production builtin asset missing');
if(runtime.database.driver.prepare("SELECT count(*) AS count FROM fhir_resource WHERE resource_type='Patient'").get().count!==0)throw new Error('production bootstrap wrote clinical patients');
const archive=new URL('./install.tar.gz',import.meta.url).pathname;
await createTar({cwd:new URL('./candidate',import.meta.url).pathname,gzip:true,portable:true,noMtime:true,file:archive},${JSON.stringify(['manifest.json', 'checksums.json', 'signature.json', ...Object.keys(sections)])});
const body=JSON.stringify({archiveBase64:readFileSync(archive).toString('base64')});
const headers={cookie,origin:'http://localhost','content-type':'application/json','idempotency-key':'production-install-841','x-clinmesh-practitioner-role':context.actor.practitionerRoleId};
const installed=await runtime.app.request('/api/his/v1/admin/disease-packs/install',{method:'POST',headers,body});
const result=await installed.json();
if(installed.status!==200||!result.installed||result.version.trustLevel!=='trusted-signed'||!result.version.examResult.passed||result.version.examResult.llmInvocationCount!==0)throw new Error('production install failed: '+JSON.stringify(result));
const listed=await runtime.app.request('/api/his/v1/admin/disease-packs/versions',{headers:{cookie}});
const versions=await listed.json();
if(listed.status!==200||versions.items.length!==4||versions.items.filter(item=>item.packId===result.version.packId&&item.contentHash===result.version.contentHash).length!==1||versions.items.filter(item=>item.trustLevel==='builtin').length!==3)throw new Error('production version evidence mismatch');
const replay=await runtime.app.request('/api/his/v1/admin/disease-packs/install',{method:'POST',headers,body});
if(replay.status!==200||JSON.stringify(await replay.json())!==JSON.stringify(result))throw new Error('production receipt mismatch');
const catalog=await runtime.app.request('/api/his/v1/catalogs/disease-packs',{headers:{cookie}});
if((await catalog.json()).items.some(item=>item.id===result.version.packId))throw new Error('production installation implicitly enabled package');
console.info('production administrator install/query/replay passed; model calls=0');
} finally {await runtime.close()}
const sandbox=await createClinMeshRuntime({...devOptions,databasePath:new URL('./sandbox.sqlite',import.meta.url).pathname,authBaseUrl:'http://localhost',authSecret:'synthetic-production-auth-secret-843',cursorSecret:'synthetic-production-cursor-secret-843',trustedOrigins:['http://localhost'],migrationMode:'apply',demoPassword:password,skipStartupExamVerification:true,assembly:{worldMode:'sandbox',capabilityScope:'specialist-lite',enabledModules:['identity','hospital-catalog','data-governance','clinical-evidence','cds']},chatCompletionsProvider:{completeJson:async()=>{throw new Error('FORBIDDEN_MODEL_CALL')}}});
try{
await checkReload(sandbox,'admin@demo.clinmesh.local');
console.info('production sandbox/live dev-reload denied before file reads and hidden from discovery; receipts=0');
}finally{await sandbox.close()}`)
    const installPreload = join(isolated, 'forbid-install-source.mjs')
    writeFileSync(installPreload, buildForbiddenExamReadPreload(isolated, 'FORBIDDEN_INSTALL_READ'))
    try {
      cpSync(resolve(rootDir, 'apps/server/reference-drizzle'), join(isolated, 'reference-drizzle'), { recursive: true })
      for (const path of OFFLINE_RUNTIME_ASSET_PATHS) {
        mkdirSync(dirname(join(targetDist, path)), { recursive: true })
        cpSync(join(dist, path), join(targetDist, path))
      }
      const installResult = spawnSync(process.execPath, ['--import', installPreload, installScript], { cwd: isolated, encoding: 'utf8', timeout: 45_000, env: { ...process.env, NODE_PATH: '', NODE_ENV: 'development' } })
      if (installResult.error !== undefined || installResult.status !== 0) throw new Error(`无源码正式管理员安装失败：${installResult.error?.message ?? installResult.status}\n${installResult.stdout}\n${installResult.stderr}`)
      const reloadEvidence = z.strictObject({ denial: apiErrorSchema, discovery: activeHisOperationsResponseSchema })
      for (const world of ['sandbox', 'live']) {
        const { denial, discovery } = reloadEvidence.parse(JSON.parse(readFileSync(join(isolated, `${world}.json`), 'utf8')))
        if (denial.error.code !== 'PACK_DEV_RELOAD_NOT_ALLOWED' || discovery.worldMode !== world || discovery.operations.some(op => op.id === 'admin.disease-packs.dev-reload')) {
          throw new Error(`生产 ${world} 开发重载拒绝或操作发现结果不符`)
        }
      }
    } finally {
      rmSync(join(isolated, 'reference-drizzle'), { recursive: true, force: true })
      rmSync(join(targetDist, 'data/manifests'), { recursive: true, force: true })
    }
    rmSync(join(fixture, 'signature.json'))
    for (const invalidSource of [
      `function evaluate() { return JSON.stringify({kind:'quantity',unit:'mmol/L',value:99}) }`,
      `function evaluate() { while(true) {} }`,
      `function evaluate() { return JSON.stringify({kind:'quantity',unit:'mmol/L',value:'invalid'}) }`,
    ]) {
      sections['operators/double.js'] = invalidSource
      manifest.operators[0]!.sha256 = sha(invalidSource)
      if (run(1).passed) throw new Error('无源码制品考卷错误放行故障算子')
    }
    manifest.operators[0]!.id = 'ckd-epi-2021'
    const throwingSource = 'function evaluate() { throw new Error("PACKAGE_CODE_MUST_FAIL") }'
    manifest.operators[0]!.sha256 = sha(throwingSource)
    sections['operators/double.js'] = throwingSource
    sections['data/clinical.json'] = JSON.stringify({ toolPolicy: { allowedTools: [], forbiddenActions: [] }, formulaRefs: [{ formulaId: 'ckd-epi-2021', version: 1 }] })
    sections['data/exam-suite.json'] = JSON.stringify({ examSuite: { passThreshold: 1, cases: [{
      caseId: 'same-name-formula', titleZh: '同名公式不可替代抛错包代码', expectedActive: false, facts: [],
      operatorChecks: [{ operatorId: 'ckd-epi-2021', operatorVersion: 1, expected: { kind: 'unavailable', reason: 'insufficient-input' } }],
    }] } })
    const collision = run(1)
    const checks = collision.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks
    const collisionChecks = z.array(z.object({
      operatorId: z.literal('ckd-epi-2021'), operatorVersion: z.literal(1),
      expected: z.object({ kind: z.literal('unavailable'), reason: z.literal('insufficient-input') }).strict(),
      actual: z.object({ kind: z.literal('unavailable'), reason: z.literal('operator-failed') }).strict(),
      passed: z.literal(false),
      failure: z.object({
        reason: z.literal('runtime-exception'), deterministic: z.literal(true),
        detail: z.string().includes('PACKAGE_CODE_MUST_FAIL'),
        durationMs: z.number().nonnegative(), cpuTimeMs: z.number().nonnegative(),
        interruptTicks: z.number().int().min(0).max(100), cacheHit: z.literal(false),
      }).strict(),
    }).strict()).length(1).safeParse(checks)
    if (collision.passed || !collisionChecks.success) throw new Error(`同名平台公式未证明执行了候选包代码沙箱：${JSON.stringify(checks)}`)
    manifest.operators[0]!.id = 'smoking-present'
    manifest.operators[0]!.inputCategories = ['bedside-questionnaire']
    const smokingSource = `function evaluate(json) { const fact = JSON.parse(json).facts.find(f => f.itemCode.code === 'smoking-status'); return JSON.stringify(fact ? {kind:'quantity',unit:'1',value:1} : {kind:'unavailable',reason:'insufficient-input'}); }`
    manifest.operators[0]!.sha256 = sha(smokingSource)
    sections['operators/double.js'] = smokingSource
    sections['data/clinical.json'] = JSON.stringify({ toolPolicy: { allowedTools: [], forbiddenActions: [] } })
    const riskFactDeclarations = [{ code: 'smoking-status', display: '合成吸烟史', valueType: 'enum', options: ['never', 'current'] }]
    const riskCase = {
      caseId: 'subject-risk', titleZh: '合成风险输入物化', expectedActive: false,
      riskFacts: [{ code: 'smoking-status', presence: 'present', value: 'current' }],
      operatorChecks: [{ operatorId: 'smoking-present', operatorVersion: 1, expected: { kind: 'quantity', unit: '1', value: 1 } }],
    }
    for (const subjectKind of ['outpatient', 'inpatient']) {
      sections['data/exam-suite.json'] = JSON.stringify({ examSuite: { passThreshold: 1, riskFactDeclarations, cases: [{ ...riskCase, subjectKind }] } })
      const riskResponse = run(0)
      if (!riskResponse.passed || !isDeepStrictEqual(riskResponse.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks, [{
        operatorId: 'smoking-present', operatorVersion: 1,
        expected: { kind: 'quantity', unit: '1', value: 1 }, actual: { kind: 'quantity', unit: '1', value: 1 }, passed: true,
      }])) throw new Error(`${subjectKind} 风险事实未进入真实算子`)
    }
    sections['data/exam-suite.json'] = JSON.stringify({ examSuite: { passThreshold: 1, riskFactDeclarations, cases: [{ ...riskCase, subjectKind: 'inpatient',
      operatorChecks: [{ operatorId: 'smoking-present', operatorVersion: 1, expected: { kind: 'unavailable', reason: 'insufficient-input' } }],
    }] } })
    const discardedRisk = run(1)
    if (discardedRisk.passed || !isDeepStrictEqual(discardedRisk.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks, [{
      operatorId: 'smoking-present', operatorVersion: 1,
      expected: { kind: 'unavailable', reason: 'insufficient-input' }, actual: { kind: 'quantity', unit: '1', value: 1 }, passed: false,
    }])) throw new Error('住院风险事实被静默丢弃，错误通过了输入不足预期')
    for (const extras of [
      { triageVitals: { diastolicMmHg: 80, systolicMmHg: 120, oxygenSaturationPct: 98, pulseBpm: 75 } },
    ]) {
      sections['data/exam-suite.json'] = JSON.stringify({ examSuite: { passThreshold: 1, cases: [{
        caseId: 'inpatient-extras', titleZh: '住院缺少物化能力必须拒绝', expectedActive: false, subjectKind: 'inpatient', ...extras,
        operatorChecks: [{ operatorId: 'smoking-present', operatorVersion: 1, expected: { kind: 'unavailable', reason: 'insufficient-input' } }],
      }] } })
      const unavailable = runProcess(1)
      if (unavailable.stdout.trim() !== '' || !unavailable.stderr.includes('inpatient-extras') || !unavailable.stderr.includes(Object.keys(extras)[0]!)) {
        throw new Error('住院输入物化能力缺失未明确拒绝')
      }
    }
    if (existsSync(join(isolated, '.git')) || existsSync(join(isolated, 'src')) || existsSync(join(targetDist, 'data/manifests'))) throw new Error('隔离考场误带仓库资料')
  } finally {
    rmSync(isolated, { recursive: true, force: true })
  }
}
