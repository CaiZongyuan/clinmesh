import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { dsapExamRunResponseSchema } from '../../packages/contracts/src/disease-pack-exam.ts'
import { serializeDiseasePackSigningPayload } from '../../packages/core/src/disease-pack.ts'
import { diseasePackManifestSchema } from '../../packages/contracts/src/disease-pack.ts'

export function verifyBuiltDiseasePackExam(rootDir: string): void {
  const dist = resolve(rootDir, 'apps/server/dist')
  if (!existsSync(join(dist, 'disease-pack-exam.js'))) throw new Error('缺少生产制品考卷入口 disease-pack-exam.js')
  const isolated = mkdtempSync(join(tmpdir(), 'clinmesh-artifact-exam-'))
  try {
    const targetDist = join(isolated, 'dist')
    mkdirSync(targetDist)
    for (const name of readdirSync(dist)) {
      if (name.endsWith('.js') || ['assets', 'drizzle', 'quickjs.wasm'].includes(name)) {
        cpSync(join(dist, name), join(targetDist, name), { recursive: true, dereference: true })
      }
    }
    cpSync(join(dist, 'data/hospital-packs'), join(targetDist, 'data/hospital-packs'), { recursive: true })
    const serverRequire = createRequire(resolve(rootDir, 'apps/server/package.json'))
    const copied = new Set<string>()
    const copyDependency = (name: string, from: NodeRequire) => {
      if (copied.has(name)) return
      copied.add(name)
      const manifestPath = from.resolve(`${name}/package.json`)
      const packageDir = dirname(manifestPath)
      const target = join(isolated, 'node_modules', name)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(packageDir, target, { recursive: true, dereference: true })
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: Record<string, string> }
      for (const dependency of Object.keys(manifest.dependencies ?? {})) copyDependency(dependency, createRequire(manifestPath))
    }
    copyDependency('better-sqlite3', serverRequire)
    copyDependency('quickjs-wasi', serverRequire)

    const fixture = join(isolated, 'candidate')
    mkdirSync(join(fixture, 'data'), { recursive: true })
    mkdirSync(join(fixture, 'operators'))
    const sha = (content: string) => createHash('sha256').update(content).digest('hex')
    const source = `function evaluate(json) { const input = JSON.parse(json); const fact = input.facts.find(f => f.itemCode.code === '13457-7'); return JSON.stringify(fact ? {kind:'quantity',unit:'mmol/L',value:fact.value.normalizedValue.value * 2} : {kind:'unavailable',reason:'insufficient-input'}); }`
    const manifest = {
      formatVersion: 2, id: 'isolated-exam', version: '1.0.0', publisher: 'synthetic', signingKeyId: null,
      platformVersionRange: '>=0.1.0 <2.0.0', dependencies: [], referenceDataDependencies: [], terminologyDependencies: [],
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
    writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'; const read = fs.readFileSync; fs.readFileSync = function(path, ...args) { if (/(?:\\/src\\/|\\/\\.git\\/|dsap-golden-baseline|case-simulation\\/domain)/.test(String(path))) throw new Error('FORBIDDEN_EXAM_READ:' + path); return read.call(this,path,...args); }; syncBuiltinESMExports();`)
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
    if (collision.passed || !isDeepStrictEqual(checks, [{
      operatorId: 'ckd-epi-2021', operatorVersion: 1,
      expected: { kind: 'unavailable', reason: 'insufficient-input' },
      actual: { kind: 'unavailable', reason: 'operator-failed' }, passed: false,
    }])) throw new Error('同名平台公式绕过了候选包代码沙箱')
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
