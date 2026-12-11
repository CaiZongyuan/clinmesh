import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { linkSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { diseasePackManifestSchema } from '@clinmesh/contracts/disease-pack'
import { DiseasePackTrustStore, readDiseasePackArchiveFile, verifyDiseasePackSignature } from '../src/modules/clinical-evidence/index.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const cleanups: string[] = []
afterEach(() => { for (const path of cleanups.splice(0)) rmSync(path, { recursive: true, force: true }) })
const authorCli = resolve(import.meta.dirname, '../src/disease-pack-author.ts')
function run(args: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', authorCli, ...args], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 30_000 })
  expect(result.error).toBeUndefined()
  expect(result.stderr).toBe('')
  return { exit: result.status, report: JSON.parse(result.stdout) as Record<string, unknown>, text: result.stdout }
}
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-author-'))
  cleanups.push(root)
  const input = join(root, 'input')
  const fixture = artifactExamFixture()
  for (const [name, bytes] of fixture.files) {
    if (name === 'checksums.json' || name.startsWith('operators/')) continue
    mkdirSync(dirname(join(input, name)), { recursive: true })
    writeFileSync(join(input, name), bytes)
  }
  const manifest = { ...fixture.manifest, publisher: 'offline-synthetic', signingKeyId: 'key-1' }
  writeFileSync(join(input, 'manifest.json'), JSON.stringify(manifest))
  mkdirSync(join(input, 'operators'))
  writeFileSync(join(input, 'operators/double.ts'), `function evaluate(json: string): string {
    const fact = JSON.parse(json).facts.find((f: {itemCode: {code: string}}) => f.itemCode.code === '13457-7');
    return JSON.stringify(fact ? {kind:'quantity',unit:'mmol/L',value:fact.value.normalizedValue.value * 2} : {kind:'unavailable',reason:'insufficient-input'});
  }`)
  const keys = generateKeyPairSync('ed25519')
  const privatePem = keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const privateFile = join(root, 'private.pem')
  writeFileSync(privateFile, privatePem, { mode: 0o600 })
  const trust = [{ algorithm: 'Ed25519', publisher: manifest.publisher, keyId: 'key-1', publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString() }]
  const trustFile = join(root, 'trust.json')
  writeFileSync(trustFile, JSON.stringify(trust))
  return { root, input, privatePem, privateFile, trust, trustFile }
}

describe('离线作者命令', () => {
  it('实际构建 TypeScript evaluate、签名、共用验签并通过真实沙箱考卷', () => {
    const w = workspace()
    const archive = join(w.root, 'unsigned.tar.gz')
    const signed = join(w.root, 'signed.tar.gz')
    const built = run(['build', '--input', w.input, '--output', archive])
    expect(built).toMatchObject({ exit: 0, report: { ok: true, status: 'dev-unsigned' } })
    const unsigned = readDiseasePackArchiveFile(archive)
    expect(unsigned.files.has('operators/double.ts')).toBe(false)
    expect(Buffer.from(unsigned.files.get('operators/double.js')!).toString()).toContain('function evaluate(')
    const signResult = run(['sign', '--input', archive, '--output', signed, '--private-key-file', w.privateFile])
    expect(signResult).toMatchObject({ exit: 0, report: { ok: true, status: 'signed' } })
    expect(signResult.text).not.toContain(w.privatePem)
    expect(signResult.text).not.toContain(w.privateFile)
    const artifact = readDiseasePackArchiveFile(signed)
    expect(artifact.contentHash).toBe(unsigned.contentHash)
    expect([...artifact.files.values()].map(bytes => Buffer.from(bytes).toString()).join()).not.toContain('PRIVATE KEY')
    expect(verifyDiseasePackSignature(artifact, new DiseasePackTrustStore(w.trust))).toMatchObject({ status: 'trusted-signed' })
    expect(run(['verify', '--input', signed, '--trust-file', w.trustFile])).toMatchObject({ exit: 0, report: { ok: true, status: 'trusted-signed' } })
    const exam = run(['exam', '--input', signed, '--trust-file', w.trustFile, '--as-of', '2026-12-10T08:00:00Z'])
    expect(exam).toMatchObject({ exit: 0, report: { ok: true, exam: { passed: true, llmInvocationCount: 0, report: { publicTrapRun: { passedTraps: 8 } } } } })
    expect(readFileSync(archive).length).toBeGreaterThan(0)
  }, 60_000)

  it.each(['js', 'mjs', 'cjs'])('构建 .%s 全局脚本并通过真实沙箱考卷', extension => {
    const w = workspace()
    const entryFile = `operators/double.${extension}`
    const manifest = diseasePackManifestSchema.parse(JSON.parse(readFileSync(join(w.input, 'manifest.json'), 'utf8')))
    manifest.operators[0]!.entryFile = entryFile
    writeFileSync(join(w.input, 'manifest.json'), JSON.stringify(manifest))
    rmSync(join(w.input, 'operators/double.ts'))
    writeFileSync(join(w.input, entryFile), `function evaluate(json) {
      const fact = JSON.parse(json).facts.find(f => f.itemCode.code === '13457-7');
      return JSON.stringify(fact ? {kind:'quantity',unit:'mmol/L',value:fact.value.normalizedValue.value * 2} : {kind:'unavailable',reason:'insufficient-input'});
    }`)
    const archive = join(w.root, 'unsigned.tar.gz')
    expect(run(['build', '--input', w.input, '--output', archive])).toMatchObject({ exit: 0, report: { ok: true, status: 'dev-unsigned' } })
    const artifact = readDiseasePackArchiveFile(archive)
    expect(artifact.manifest.operators[0]!.entryFile).toBe(entryFile)
    expect(artifact.files.has(entryFile)).toBe(true)
    const signed = join(w.root, 'signed.tar.gz')
    expect(run(['sign', '--input', archive, '--output', signed, '--private-key-file', w.privateFile]).exit).toBe(0)
    expect(run(['exam', '--input', signed, '--trust-file', w.trustFile, '--as-of', '2026-12-10T08:00:00Z'])).toMatchObject({
      exit: 0, report: { ok: true, exam: { passed: true, llmInvocationCount: 0, report: { publicTrapRun: { passedTraps: 8 } } } },
    })
  }, 60_000)

  it.each([
    ['未声明脚本', (w: ReturnType<typeof workspace>) => writeFileSync(join(w.input, 'operators/undeclared.js'), 'function evaluate() {}'), 'PACK_ARCHIVE_REJECTED'],
    ['界面文件', (w: ReturnType<typeof workspace>) => writeFileSync(join(w.input, 'page.html'), '<h1>forbidden</h1>'), 'PACK_ARCHIVE_REJECTED'],
    ['模块导入', (w: ReturnType<typeof workspace>) => writeFileSync(join(w.input, 'operators/double.ts'), 'import fs from "node:fs"; function evaluate() {return "{}"}'), 'PACK_CODE_FORBIDDEN'],
    ['非法 UTF-8', (w: ReturnType<typeof workspace>) => writeFileSync(join(w.input, 'operators/double.ts'), Buffer.from([0xff, 0xfe])), 'PACK_AUTHOR_COMMAND_FAILED'],
    ['单文件上限', (w: ReturnType<typeof workspace>) => writeFileSync(join(w.input, 'operators/double.ts'), Buffer.alloc(4 * 1024 * 1024 + 1)), 'PACK_ARCHIVE_REJECTED'],
    ['符号链接', (w: ReturnType<typeof workspace>) => symlinkSync(w.privateFile, join(w.input, 'leaked.pem')), 'PACK_ARCHIVE_REJECTED'],
    ['硬链接', (w: ReturnType<typeof workspace>) => linkSync(w.privateFile, join(w.input, 'leaked.pem')), 'PACK_ARCHIVE_REJECTED'],
  ])('构建拒绝%s并输出结构化失败', (_name, change, code) => {
    const w = workspace()
    change(w)
    const result = run(['build', '--input', w.input, '--output', join(w.root, 'rejected.tar.gz')])
    expect(result).toMatchObject({ exit: 1, report: { ok: false, error: { code } } })
    expect(result.text).not.toContain('PRIVATE KEY')
    expect(result.text).not.toContain(w.privateFile)
  })

  it('未签名不伪装为可信，不受信签名在校验与考卷两条命令均失败', () => {
    const w = workspace()
    const archive = join(w.root, 'unsigned.tar.gz')
    const signed = join(w.root, 'signed.tar.gz')
    expect(run(['build', '--input', w.input, '--output', archive]).exit).toBe(0)
    expect(run(['verify', '--input', archive])).toMatchObject({ exit: 0, report: { status: 'dev-unsigned' } })
    expect(run(['sign', '--input', archive, '--output', signed, '--private-key-file', w.privateFile]).exit).toBe(0)
    for (const command of ['verify', 'exam']) expect(run([command, '--input', signed])).toMatchObject({ exit: 1, report: { ok: false, error: { code: 'PACK_PUBLISHER_UNTRUSTED' } } })
  }, 60_000)

  it('签名失败不泄漏私钥输入，考卷失败保留逐例结果和失败退出码', () => {
    const w = workspace()
    writeFileSync(join(w.input, 'operators/double.ts'), 'function evaluate() { return JSON.stringify({kind:"quantity",unit:"mmol/L",value:99}) }')
    const archive = join(w.root, 'bad-operator.tar.gz')
    expect(run(['build', '--input', w.input, '--output', archive]).exit).toBe(0)
    const signed = join(w.root, 'bad-operator-signed.tar.gz')
    expect(run(['sign', '--input', archive, '--output', signed, '--private-key-file', w.privateFile]).exit).toBe(0)
    writeFileSync(w.privateFile, 'PRIVATE-KEY-MUST-NOT-LEAK')
    const failure = run(['sign', '--input', archive, '--output', join(w.root, 'not-written.tar.gz'), '--private-key-file', w.privateFile])
    expect(failure).toMatchObject({ exit: 1, report: { ok: false } })
    expect(failure.text).not.toContain('MUST-NOT-LEAK')
    expect(failure.text).not.toContain(w.privateFile)
    expect(run(['exam', '--input', signed, '--trust-file', w.trustFile, '--as-of', '2026-12-10T08:00:00Z'])).toMatchObject({ exit: 1, report: { ok: false, exam: { passed: false, report: { packRuns: [{ failedCases: 1 }] } } } })
  }, 60_000)
})
