import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assembleDiseasePackArtifact, DiseasePackRegistry, type LoadedDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function directory(artifact: LoadedDiseasePackArtifact, builtin = false) {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-registry-trust-'))
  roots.push(root)
  const target = builtin ? join(root, 'disease-packs', artifact.manifest.id) : root
  for (const [path, bytes] of artifact.files) {
    mkdirSync(dirname(join(target, path)), { recursive: true })
    writeFileSync(join(target, path), bytes)
  }
  return root
}

const invalidSignature = Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: 'synthetic-key', signature: Buffer.alloc(64).toString('base64') }))

describe.each(['sandbox', 'live'] as const)('%s 注册入口的共同信任边界', worldMode => {
  it.each(['discovered', 'persisted'] as const)('%s 内置来源不能豁免附加的错误签名，重复安装注册也须重验', provenance => {
    const original = artifactExamFixture()
    const registry = new DiseasePackRegistry({ worldMode,
      ...(provenance === 'discovered' ? { builtinPacksModuleDir: directory(original, true) }
        : { includeBuiltinDraftPacks: false, isPersistedBuiltin: artifact => artifact.contentHash === original.contentHash }),
    })
    expect(registry.registerInstalledArtifact(original).trustLevel).toBe('builtin')
    const before = registry.listCatalogSummaries()
    const files = new Map(original.files)
    files.set('signature.json', invalidSignature)
    const invalid = assembleDiseasePackArtifact(files)
    expect(invalid.contentHash).toBe(original.contentHash)
    for (const register of [() => registry.registerArtifact(invalid), () => registry.registerInstalledArtifact(invalid),
      () => registry.loadDirectory(directory(invalid))]) {
      expect(register).toThrowError(expect.objectContaining({ code: 'PACK_SIGNATURE_INVALID' }))
      expect(registry.listCatalogSummaries()).toEqual(before)
      expect(registry.getArtifact(original.manifest.id, original.manifest.version).files.has('signature.json')).toBe(false)
    }
  })

  it('无签名却声明密钥的开发包不能由旧入口放行', () => {
    const original = artifactExamFixture()
    const files = new Map(original.files)
    files.set('manifest.json', Buffer.from(JSON.stringify({ ...original.manifest, signingKeyId: 'synthetic-key' })))
    const artifact = assembleDiseasePackArtifact(files)
    const registry = new DiseasePackRegistry({ worldMode, includeBuiltinDraftPacks: false })
    expect(() => registry.registerArtifact(artifact)).toThrowError(expect.objectContaining({ code: 'PACK_PUBLISHER_UNTRUSTED' }))
    expect(registry.hasPack(artifact.manifest.id, artifact.manifest.version)).toBe(false)
  })

  it('未配置公钥时仍拒绝带签名的外部包', () => {
    const original = artifactExamFixture()
    const files = new Map(original.files)
    files.set('signature.json', invalidSignature)
    const registry = new DiseasePackRegistry({ worldMode, includeBuiltinDraftPacks: false })
    expect(() => registry.registerArtifact(assembleDiseasePackArtifact(files))).toThrowError(expect.objectContaining({ code: 'PACK_SIGNATURE_INVALID' }))
  })
})
