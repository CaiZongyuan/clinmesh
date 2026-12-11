import { createPrivateKey, sign } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { create as createTar } from 'tar'
import ts from 'typescript'
import { diseasePackManifestSchema } from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError, serializeDiseasePackSigningPayload } from '@clinmesh/core/disease-pack'
import {
  DiseasePackTrustConfigError,
  assembleDiseasePackArtifact,
  readDiseasePackArchiveBytes,
  readDiseasePackArchiveFile,
  readDiseasePackDirectory,
  readDiseasePackDirectoryFiles,
  readDiseasePackTrustStore,
  sha256HexBytes,
  verifyDiseasePackSignature,
  type LoadedDiseasePackArtifact,
} from './modules/clinical-evidence/index.ts'
import { runDiseasePackArtifactExam } from './disease-pack-exam.ts'

function rejectSource(): never {
  throw new DiseasePackValidationError('PACK_CODE_FORBIDDEN', '算子必须为定义全局 evaluate 的单文件纯计算脚本，不支持导入、导出或模块能力')
}

function compileOperator(bytes: Uint8Array, fileName: string): Uint8Array {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS)
  let entry = false
  const inspect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node)
      || ts.isExportAssignment(node) || ts.isModuleDeclaration(node)
      || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      || (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword || mod.kind === ts.SyntaxKind.DefaultKeyword))) rejectSource()
    if (ts.isFunctionDeclaration(node) && node.parent === tree && node.name?.text === 'evaluate' && node.body !== undefined) entry = true
    ts.forEachChild(node, inspect)
  }
  inspect(tree)
  if (!entry) rejectSource()
  const compiled = ts.transpileModule(source, { fileName: 'operator.ts', reportDiagnostics: true, compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None, removeComments: true, newLine: ts.NewLineKind.LineFeed,
  } })
  if (compiled.diagnostics?.some(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)) rejectSource()
  return Buffer.from(compiled.outputText)
}

function buildArtifact(directory: string): LoadedDiseasePackArtifact {
  const files = readDiseasePackDirectoryFiles(directory)
  if (files.has('signature.json')) throw new DiseasePackValidationError('PACK_SIGNATURE_INVALID', '已签名制品不能作为构建源码，请保留原制品并使用未签名作者目录', 422)
  const manifest = diseasePackManifestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get('manifest.json'))))
  for (const operator of manifest.operators) {
    const tsPath = operator.entryFile.replace(/\.[cm]?js$/, '.ts')
    if (files.has(tsPath) && files.has(operator.entryFile)) rejectSource()
    const inputPath = files.has(tsPath) ? tsPath : operator.entryFile
    const bytes = files.get(inputPath)
    if (bytes === undefined) rejectSource()
    const output = compileOperator(bytes, inputPath)
    files.delete(inputPath)
    files.set(operator.entryFile, output)
    operator.sha256 = sha256HexBytes(output)
  }
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
  files.set('checksums.json', Buffer.from(JSON.stringify({ files: [...files].filter(([path]) => path !== 'manifest.json' && path !== 'checksums.json').map(([path, bytes]) => ({ path, sha256: sha256HexBytes(bytes) })) })))
  return assembleDiseasePackArtifact(files)
}

async function publishArchive(artifact: LoadedDiseasePackArtifact, output: string): Promise<void> {
  const checked = assembleDiseasePackArtifact(artifact.files)
  const staging = mkdtempSync(join(tmpdir(), 'clinmesh-pack-author-'))
  try {
    for (const [path, bytes] of checked.files) {
      const target = join(staging, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
    }
    const chunks: Buffer[] = []
    for await (const chunk of createTar({ cwd: staging, gzip: true, portable: true, noMtime: true }, [...checked.files.keys()].sort())) chunks.push(Buffer.from(chunk))
    const archive = Buffer.concat(chunks)
    readDiseasePackArchiveBytes(archive)
    writeFileSync(output, archive, { flag: 'wx' })
  } finally { rmSync(staging, { force: true, recursive: true }) }
}

function signArtifact(artifact: LoadedDiseasePackArtifact, keyFile: string): LoadedDiseasePackArtifact {
  if (artifact.manifest.signingKeyId === null) throw new DiseasePackValidationError('PACK_SIGNATURE_INVALID', '签名前须在清单声明 signingKeyId', 422)
  const stat = lstatSync(keyFile)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) throw new Error('invalid key input')
  const key = createPrivateKey(readFileSync(keyFile))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('invalid key algorithm')
  const payload = serializeDiseasePackSigningPayload({ manifest: artifact.manifest, files: artifact.checksums })
  const signature = sign(null, Buffer.from(payload), key).toString('base64')
  const files = new Map(artifact.files)
  files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: artifact.manifest.signingKeyId, signature })))
  return assembleDiseasePackArtifact(files)
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    input: { type: 'string' }, output: { type: 'string' }, 'private-key-file': { type: 'string' },
    'trust-file': { type: 'string' }, 'as-of': { type: 'string' },
  } })
  const command = positionals[0]
  if (positionals.length !== 1 || !['build', 'sign', 'verify', 'exam'].includes(command ?? '') || values.input === undefined) throw new Error('invalid arguments')
  if ((command === 'build' || command === 'sign') && values.output === undefined) throw new Error('output required')
  if (command === 'sign' && values['private-key-file'] === undefined) throw new Error('key required')
  if (command === 'build') {
    const artifact = buildArtifact(values.input)
    await publishArchive(artifact, values.output!)
    return { ok: true, command, status: 'dev-unsigned', contentHash: artifact.contentHash, packId: artifact.manifest.id, packVersion: artifact.manifest.version }
  }
  const input = lstatSync(values.input).isDirectory() ? readDiseasePackDirectory(values.input) : readDiseasePackArchiveFile(values.input)
  if (command === 'sign') {
    const artifact = signArtifact(input, values['private-key-file']!)
    await publishArchive(artifact, values.output!)
    return { ok: true, command, status: 'signed', contentHash: artifact.contentHash, keyId: artifact.signature!.keyId }
  }
  const store = readDiseasePackTrustStore(values['trust-file'] === undefined ? {} : { CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS_FILE: values['trust-file'] })
  const verification = verifyDiseasePackSignature(input, store)
  if (command === 'verify') return { ok: true, command, ...verification }
  const exam = await runDiseasePackArtifactExam(input, values['as-of'] === undefined ? {} : { asOf: values['as-of'] })
  process.exitCode = exam.passed ? 0 : 1
  return { ok: exam.passed, command, ...verification, exam }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then(report => { console.info(JSON.stringify(report)) }).catch((error: unknown) => {
    const code = error instanceof DiseasePackValidationError || error instanceof DiseasePackTrustConfigError ? error.code : 'PACK_AUTHOR_COMMAND_FAILED'
    console.info(JSON.stringify({ ok: false, error: { code, message: '离线专病包命令失败；请核对命令参数、输入格式与密钥配置' } }))
    process.exitCode = 1
  })
}
