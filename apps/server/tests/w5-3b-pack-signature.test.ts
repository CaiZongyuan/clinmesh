import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { serializeDiseasePackSigningPayload } from '@clinmesh/core/disease-pack'
import {
  assembleDiseasePackArtifact,
  DiseasePackTrustStore,
  verifyDiseasePackSignature,
  readDiseasePackTrustStore,
} from '../src/modules/clinical-evidence/index.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const keys = [generateKeyPairSync('ed25519'), generateKeyPairSync('ed25519')]
const config = keys.map((key, index) => ({
  publisher: 'synthetic-publisher', keyId: `rotation-${index}`, algorithm: 'Ed25519',
  publicKey: key.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
}))

function candidate(index: number, manifestChanges: Record<string, unknown> = {}) {
  const files = new Map(artifactExamFixture().files)
  const manifest = JSON.parse(Buffer.from(files.get('manifest.json')!).toString()) as Record<string, unknown>
  delete manifest.applicability
  delete manifest.exclusiveSlots
  delete manifest.relations
  Object.assign(manifest, { publisher: 'synthetic-publisher', signingKeyId: `rotation-${index}` }, manifestChanges)
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
  const unsigned = assembleDiseasePackArtifact(files)
  const payload = serializeDiseasePackSigningPayload({ manifest: unsigned.manifest, files: unsigned.checksums })
  const signature = sign(null, Buffer.from(payload), keys[index]!.privateKey).toString('base64')
  files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: `rotation-${index}`, signature })))
  return { files, unsigned, payload }
}

describe('专病包共用只读验签', () => {
  it('两把轮换密钥验证精确字节，保留历史可选字段与不含签名的内容哈希', () => {
    const store = new DiseasePackTrustStore(config)
    for (const index of [0, 1]) {
      const { files, unsigned, payload } = candidate(index)
      const result = verifyDiseasePackSignature(assembleDiseasePackArtifact(files), store)
      expect(result).toMatchObject({ status: 'trusted-signed', publisher: 'synthetic-publisher', keyId: `rotation-${index}`, contentHash: unsigned.contentHash })
      expect(createHash('sha256').update(payload).digest('hex')).toBe(unsigned.contentHash)
      expect(payload).not.toContain('applicability')
      expect(payload).not.toContain('exclusiveSlots')
      expect(payload).not.toContain('relations')
      expect(store.list()).toContainEqual({ publisher: 'synthetic-publisher', keyId: `rotation-${index}`, algorithm: 'Ed25519', publicKeyFingerprint: createHash('sha256').update(keys[index]!.publicKey.export({ format: 'der', type: 'spki' })).digest('hex') })
    }
  })

  it('逻辑相同清单的键顺序、空白和文件清单顺序不改变规范化签名', () => {
    const { files, unsigned } = candidate(0)
    const manifest = JSON.parse(Buffer.from(files.get('manifest.json')!).toString()) as Record<string, unknown>
    files.set('manifest.json', Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(manifest).reverse()), null, 2)))
    files.set('checksums.json', Buffer.from(JSON.stringify({ files: [...unsigned.checksums].reverse() })))
    expect(verifyDiseasePackSignature(assembleDiseasePackArtifact(files), new DiseasePackTrustStore(config))).toMatchObject({ status: 'trusted-signed', contentHash: unsigned.contentHash })
  })

  it.each([
    ['数据字节', (files: Map<string, Uint8Array>) => files.set('operators/double.js', Buffer.from('function evaluate() {}')), 'PACK_SIGNATURE_INVALID'],
    ['重算哈希的清单', (files: Map<string, Uint8Array>) => {
      const manifest = JSON.parse(Buffer.from(files.get('manifest.json')!).toString()) as Record<string, unknown>
      files.set('manifest.json', Buffer.from(JSON.stringify({ ...manifest, titleZh: '篡改标题' })))
    }, 'PACK_SIGNATURE_INVALID'],
    ['路径替换', (files: Map<string, Uint8Array>) => { files.set('operators/renamed.js', files.get('operators/double.js')!); files.delete('operators/double.js') }, 'PACK_ARCHIVE_REJECTED'],
    ['错误签名', (files: Map<string, Uint8Array>) => files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', keyId: 'rotation-0', signature: Buffer.alloc(64).toString('base64') }))), 'PACK_SIGNATURE_INVALID'],
    ['非规范编码', (files: Map<string, Uint8Array>) => {
      const value = JSON.parse(Buffer.from(files.get('signature.json')!).toString()) as { signature: string }
      files.set('signature.json', Buffer.from(JSON.stringify({ ...value, signature: value.signature.replace(/=+$/, '') })))
    }, 'PACK_SIGNATURE_INVALID'],
    ['错算法', (files: Map<string, Uint8Array>) => files.set('signature.json', Buffer.from(JSON.stringify({ algorithm: 'RSA', keyId: 'rotation-0', signature: 'AA==' }))), 'PACK_SIGNATURE_INVALID'],
    ['错密钥编号', (files: Map<string, Uint8Array>) => {
      const value = JSON.parse(Buffer.from(files.get('signature.json')!).toString()) as Record<string, unknown>
      files.set('signature.json', Buffer.from(JSON.stringify({ ...value, keyId: 'rotation-1' })))
    }, 'PACK_SIGNATURE_INVALID'],
    ['无清单密钥编号', (files: Map<string, Uint8Array>) => {
      const value = JSON.parse(Buffer.from(files.get('manifest.json')!).toString()) as Record<string, unknown>
      files.set('manifest.json', Buffer.from(JSON.stringify({ ...value, signingKeyId: null })))
    }, 'PACK_SIGNATURE_INVALID'],
  ])('%s 不能通过重新验签或降级', (_name, change, code) => {
    const { files } = candidate(0)
    change(files)
    expect(() => verifyDiseasePackSignature({ ...artifactExamFixture(), files, trustLevel: 'builtin' }, new DiseasePackTrustStore(config))).toThrow(expect.objectContaining({ code }))
  })

  it('不受信签名失败，真实未签名明确返回开发态，不能由调用方伪造信任', () => {
    const { files } = candidate(0)
    expect(() => verifyDiseasePackSignature(assembleDiseasePackArtifact(files), new DiseasePackTrustStore())).toThrow(expect.objectContaining({ code: 'PACK_PUBLISHER_UNTRUSTED' }))
    const unsigned = artifactExamFixture()
    expect(verifyDiseasePackSignature({ ...unsigned, trustLevel: 'trusted-signed' }, new DiseasePackTrustStore())).toMatchObject({ status: 'dev-unsigned' })
    expect(() => verifyDiseasePackSignature(assembleDiseasePackArtifact(files), new DiseasePackTrustStore([{ ...config[0], publisher: 'other-publisher' }]))).toThrow(expect.objectContaining({ code: 'PACK_PUBLISHER_UNTRUSTED' }))
  })

  it.each([
    { entries: [config[0], config[0]], name: '重复密钥' },
    { entries: [config[0], { ...config[1], keyId: 'rotation-0' }], name: '冲突密钥' },
    { entries: [{ ...config[0], algorithm: 'RSA' }], name: '错误算法' },
    { entries: [{ ...config[0], publicKey: 'invalid-key-MUST-NOT-LEAK' }], name: '非法公钥' },
    { entries: [{ ...config[0], publicKey: keys[0]!.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() }], name: '私钥' },
    { entries: [{ ...config[0], publicKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'pem', type: 'spki' }).toString() }], name: '错误类型公钥' },
  ])('拒绝配置：$name', ({ entries }) => {
    expect(() => new DiseasePackTrustStore(entries)).toThrow(expect.objectContaining({ code: 'PACK_TRUST_CONFIG_INVALID' }))
    try { new DiseasePackTrustStore(entries) } catch (error) {
      expect(String(error)).not.toContain('MUST-NOT-LEAK')
      expect(String(error)).not.toContain('BEGIN')
    }
  })

  it('环境与部署文件互斥且只读取配置，错误不包含路径、原文或密钥', () => {
    const root = mkdtempSync(join(tmpdir(), 'clinmesh-trust-config-'))
    try {
      const path = join(root, 'public-keys.json')
      writeFileSync(path, JSON.stringify(config))
      expect(readDiseasePackTrustStore({ CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS_FILE: 'public-keys.json' }, root).list()).toEqual(new DiseasePackTrustStore(config).list())
      expect(readDiseasePackTrustStore({ CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS: JSON.stringify(config) }).list()).toHaveLength(2)
      const store = new DiseasePackTrustStore(config)
      store.list()[0]!.keyId = 'modified'
      expect(store.list()[0]!.keyId).toBe('rotation-0')
      for (const environment of [
        { CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS_FILE: path, CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS: '[]' },
        { CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS: 'secret-MUST-NOT-LEAK' },
        { CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS_FILE: join(root, 'missing') },
      ]) {
        expect(() => readDiseasePackTrustStore(environment)).toThrow(expect.objectContaining({ code: 'PACK_TRUST_CONFIG_INVALID' }))
        try { readDiseasePackTrustStore(environment) } catch (error) { expect(String(error)).not.toContain(root); expect(String(error)).not.toContain('MUST-NOT-LEAK') }
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
