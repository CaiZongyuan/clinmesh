import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { DiseasePackTrustedPublisherSummary, DiseasePackTrustLevel } from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError, serializeDiseasePackSigningPayload } from '@clinmesh/core/disease-pack'
import { assembleDiseasePackArtifact, type LoadedDiseasePackArtifact } from './disease-pack-artifact-reader.ts'

const trustedPublishersConfigSchema = z.array(z.strictObject({
  algorithm: z.literal('Ed25519'),
  keyId: z.string().trim().min(1).max(128),
  publisher: z.string().trim().min(1).max(128),
  publicKey: z.string().max(4096).regex(/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\s*$/),
})).max(256)

export class DiseasePackTrustConfigError extends Error {
  readonly code = 'PACK_TRUST_CONFIG_INVALID'
  constructor() { super('专病包受信发布者配置无效，请核对唯一发布者/密钥编号及 Ed25519 SPKI 公钥') }
}

interface TrustedKey {
  readonly key: KeyObject
  readonly summary: DiseasePackTrustedPublisherSummary
}

export class DiseasePackTrustStore {
  readonly #keys = new Map<string, TrustedKey>()

  constructor(config: unknown = []) {
    try {
      for (const entry of trustedPublishersConfigSchema.parse(config)) {
        const identity = JSON.stringify([entry.publisher, entry.keyId])
        if (this.#keys.has(identity)) throw new DiseasePackTrustConfigError()
        const key = createPublicKey(entry.publicKey)
        if (key.asymmetricKeyType !== 'ed25519') throw new DiseasePackTrustConfigError()
        const publicKeyFingerprint = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')
        this.#keys.set(identity, { key, summary: { algorithm: 'Ed25519', keyId: entry.keyId, publisher: entry.publisher, publicKeyFingerprint } })
      }
    } catch {
      throw new DiseasePackTrustConfigError()
    }
  }

  list(): DiseasePackTrustedPublisherSummary[] {
    return [...this.#keys.values()].map(({ summary }) => ({ ...summary })).toSorted((a, b) =>
      a.publisher < b.publisher ? -1 : a.publisher > b.publisher ? 1 : a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0)
  }

  verify(publisher: string, keyId: string, payload: string, signature: Uint8Array): DiseasePackTrustedPublisherSummary {
    const entry = this.#keys.get(JSON.stringify([publisher, keyId]))
    if (entry === undefined) throw new DiseasePackValidationError('PACK_PUBLISHER_UNTRUSTED', '制品发布者与密钥编号未受信', 422)
    if (!verify(null, Buffer.from(payload), entry.key, signature)) {
      throw new DiseasePackValidationError('PACK_SIGNATURE_INVALID', 'Ed25519 制品签名验证失败', 422)
    }
    return { ...entry.summary }
  }
}

export function readDiseasePackTrustStore(
  environment: NodeJS.ProcessEnv,
  directory = process.cwd(),
): DiseasePackTrustStore {
  try {
    const json = environment.CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS
    const file = environment.CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS_FILE
    if (json !== undefined && file !== undefined) throw new DiseasePackTrustConfigError()
    const text = file === undefined ? json : readFileSync(resolve(directory, file), 'utf8')
    return new DiseasePackTrustStore(text === undefined ? [] : JSON.parse(text))
  } catch {
    throw new DiseasePackTrustConfigError()
  }
}

export function resolveDiseasePackTrust(artifact: LoadedDiseasePackArtifact, options: {
  store: DiseasePackTrustStore
  worldMode: 'sandbox' | 'live'
  builtin?: boolean
}): DiseasePackTrustLevel {
  const verification = verifyDiseasePackSignature(artifact, options.store)
  if (verification.status === 'dev-unsigned' && artifact.manifest.signingKeyId !== null) {
    throw new DiseasePackValidationError('PACK_PUBLISHER_UNTRUSTED', '未签名开发包须明确声明 signingKeyId=null', 422)
  }
  if (options.builtin === true) return 'builtin'
  if (verification.status === 'dev-unsigned' && options.worldMode === 'live') {
    throw new DiseasePackValidationError('PACK_PUBLISHER_UNTRUSTED', 'live 仅接受受信签名的包', 422)
  }
  return verification.status
}

export function verifyDiseasePackSignature(artifact: LoadedDiseasePackArtifact, store: DiseasePackTrustStore) {
  const checked = assembleDiseasePackArtifact(artifact.files)
  const { manifest, signature, contentHash } = checked
  if (signature === undefined) return { status: 'dev-unsigned' as const, contentHash, publisher: manifest.publisher }
  if (manifest.signingKeyId === null || manifest.signingKeyId !== signature.keyId) {
    throw new DiseasePackValidationError('PACK_SIGNATURE_INVALID', '签名密钥编号必须与清单一致', 422)
  }
  const bytes = Buffer.from(signature.signature, 'base64')
  if (bytes.length !== 64 || bytes.toString('base64') !== signature.signature) {
    throw new DiseasePackValidationError('PACK_SIGNATURE_INVALID', '签名必须为规范 Base64 编码的 64 字节 Ed25519 签名', 422)
  }
  const summary = store.verify(manifest.publisher, signature.keyId, serializeDiseasePackSigningPayload({ manifest, files: checked.checksums }), bytes)
  return { status: 'trusted-signed' as const, contentHash, ...summary }
}
