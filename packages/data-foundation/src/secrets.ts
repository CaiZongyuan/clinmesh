import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { atomicWriteFile, isNotFoundError } from './fs-utils.ts'

export const s3CredentialSchema = z.object({
  kind: z.literal('s3'),
  accessKeyId: z.string().min(1).max(512),
  secretAccessKey: z.string().min(1).max(2_048),
  sessionToken: z.string().min(1).max(4_096).optional(),
}).strict()

export const huggingFaceCredentialSchema = z.object({
  kind: z.literal('huggingface'),
  token: z.string().min(1).max(2_048),
}).strict()

export const remoteCredentialSchema = z.discriminatedUnion('kind', [
  s3CredentialSchema,
  huggingFaceCredentialSchema,
])

export type S3Credential = z.infer<typeof s3CredentialSchema>
export type HuggingFaceCredential = z.infer<typeof huggingFaceCredentialSchema>
export type RemoteCredential = z.infer<typeof remoteCredentialSchema>
export type RemoteCredentialKind = RemoteCredential['kind']

const credentialFileSchema = z.object({
  schemaVersion: z.literal('clinmesh.remote-credentials.v1'),
  credentials: z.record(z.string(), remoteCredentialSchema),
}).strict()

type CredentialFileDocument = z.infer<typeof credentialFileSchema>

export type RedactedRemoteCredential =
  | {
      readonly kind: 's3'
      readonly accessKeyPreview: string
      readonly hasSecretAccessKey: true
      readonly hasSessionToken: boolean
    }
  | {
      readonly kind: 'huggingface'
      readonly tokenPreview: string
    }

function maskSecretValue(value: string): string {
  if (value.length <= 4) return '****'
  return `****${value.slice(-4)}`
}

export function redactCredential(credential: RemoteCredential): RedactedRemoteCredential {
  if (credential.kind === 's3') {
    return {
      kind: 's3',
      accessKeyPreview: maskSecretValue(credential.accessKeyId),
      hasSecretAccessKey: true,
      hasSessionToken: credential.sessionToken !== undefined && credential.sessionToken.length > 0,
    }
  }
  return {
    kind: 'huggingface',
    tokenPreview: maskSecretValue(credential.token),
  }
}

function normalizeRemoteEnvKey(remoteId: string): string {
  return remoteId.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

function readNonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  ...names: readonly string[]
): string | undefined {
  for (const name of names) {
    const value = env[name]
    if (value !== undefined && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

function parseCredentialRedacted(
  remoteId: string,
  candidate: unknown,
  source: 'input' | 'env',
): RemoteCredential {
  const parsed = remoteCredentialSchema.safeParse(candidate)
  if (!parsed.success) {
    const fieldPaths = [...new Set(parsed.error.issues.map(issue => issue.path.join('.') || 'credential'))].join(', ')
    const label = source === 'env' ? 'environment credential' : 'credential'
    throw new Error(`INVALID_REMOTE_CREDENTIAL: ${label} validation failed for remote "${remoteId}" (${fieldPaths})`)
  }
  return parsed.data
}

export interface RemoteCredentialStoreOptions {
  readonly filePath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom')

export class RemoteCredentialStore {
  readonly filePath: string
  readonly #env: Readonly<Record<string, string | undefined>>

  constructor(options?: RemoteCredentialStoreOptions) {
    this.filePath = resolve(options?.filePath ?? resolve(process.cwd(), '.data/remote-credentials.json'))
    this.#env = options?.env ?? process.env
  }

  #readPerRemoteEnv(remoteId: string, expectedKind?: RemoteCredentialKind): RemoteCredential | undefined {
    const norm = normalizeRemoteEnvKey(remoteId)
    if (norm.length === 0) return undefined

    if (expectedKind === undefined || expectedKind === 's3') {
      const accessKeyId = readNonEmptyEnv(this.#env, `CLINMESH_REMOTE_${norm}_ACCESS_KEY_ID`)
      const secretAccessKey = readNonEmptyEnv(this.#env, `CLINMESH_REMOTE_${norm}_SECRET_ACCESS_KEY`)
      const sessionToken = readNonEmptyEnv(this.#env, `CLINMESH_REMOTE_${norm}_SESSION_TOKEN`)
      if (accessKeyId !== undefined && secretAccessKey !== undefined) {
        return parseCredentialRedacted(
          remoteId,
          {
            kind: 's3',
            accessKeyId,
            secretAccessKey,
            ...(sessionToken !== undefined ? { sessionToken } : {}),
          },
          'env',
        )
      }
    }

    if (expectedKind === undefined || expectedKind === 'huggingface') {
      const token = readNonEmptyEnv(this.#env, `CLINMESH_REMOTE_${norm}_TOKEN`)
      if (token !== undefined) {
        return parseCredentialRedacted(remoteId, { kind: 'huggingface', token }, 'env')
      }
    }

    return undefined
  }

  #readGlobalEnv(remoteId: string, kind: RemoteCredentialKind): RemoteCredential | undefined {
    if (kind === 's3') {
      const accessKeyId = readNonEmptyEnv(this.#env, 'CLINMESH_S3_ACCESS_KEY_ID', 'AWS_ACCESS_KEY_ID')
      const secretAccessKey = readNonEmptyEnv(
        this.#env,
        'CLINMESH_S3_SECRET_ACCESS_KEY',
        'AWS_SECRET_ACCESS_KEY',
      )
      const sessionToken = readNonEmptyEnv(this.#env, 'CLINMESH_S3_SESSION_TOKEN', 'AWS_SESSION_TOKEN')
      if (accessKeyId !== undefined && secretAccessKey !== undefined) {
        return parseCredentialRedacted(
          remoteId,
          {
            kind: 's3',
            accessKeyId,
            secretAccessKey,
            ...(sessionToken !== undefined ? { sessionToken } : {}),
          },
          'env',
        )
      }
      return undefined
    }

    const token = readNonEmptyEnv(this.#env, 'CLINMESH_HF_TOKEN', 'HF_TOKEN', 'HUGGINGFACE_HUB_TOKEN')
    return token !== undefined ? parseCredentialRedacted(remoteId, { kind: 'huggingface', token }, 'env') : undefined
  }

  async #readFileDocument(): Promise<CredentialFileDocument> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(raw)
      } catch {
        throw new Error(`REMOTE_CREDENTIALS_CORRUPT: failed to parse credential store at "${this.filePath}"`)
      }
      const result = credentialFileSchema.safeParse(parsedJson)
      if (!result.success) {
        throw new Error(`REMOTE_CREDENTIALS_INVALID: credential store schema validation failed for "${this.filePath}"`)
      }
      return result.data
    } catch (error: unknown) {
      if (isNotFoundError(error)) {
        return { schemaVersion: 'clinmesh.remote-credentials.v1', credentials: {} }
      }
      throw error
    }
  }

  async #writeFileDocument(doc: CredentialFileDocument): Promise<void> {
    const validated = credentialFileSchema.safeParse(doc)
    if (!validated.success) {
      throw new Error('REMOTE_CREDENTIALS_INVALID: refusing to persist invalid remote credential payload')
    }
    const serialized = `${JSON.stringify(validated.data, null, 2)}\n`
    await atomicWriteFile(this.filePath, serialized, { mode: 0o600 })
  }

  async get(remoteId: string, expectedKind?: RemoteCredentialKind): Promise<RemoteCredential | undefined> {
    if (remoteId.trim().length === 0) {
      throw new Error('INVALID_REMOTE_ID: remoteId must be a non-empty string')
    }

    // 1. Per-remote environment variables always take highest precedence.
    const perRemoteEnv = this.#readPerRemoteEnv(remoteId, expectedKind)
    if (perRemoteEnv !== undefined) return perRemoteEnv

    // 2. Global environment variables for an explicitly requested kind take precedence over file.
    if (expectedKind !== undefined) {
      const globalEnv = this.#readGlobalEnv(remoteId, expectedKind)
      if (globalEnv !== undefined) return globalEnv
    }

    // 3. Fallback to local file store; if file reveals the kind, still let global env override it.
    const doc = await this.#readFileDocument()
    const stored = Object.prototype.hasOwnProperty.call(doc.credentials, remoteId)
      ? doc.credentials[remoteId]
      : undefined
    if (stored !== undefined) {
      if (expectedKind !== undefined && stored.kind !== expectedKind) {
        return undefined
      }
      const globalEnvForStoredKind = this.#readGlobalEnv(remoteId, stored.kind)
      if (globalEnvForStoredKind !== undefined) return globalEnvForStoredKind
      return stored
    }

    // 4. If kind wasn't specified and not in file, check global S3 then HF env fallbacks.
    if (expectedKind === undefined) {
      return this.#readGlobalEnv(remoteId, 's3') ?? this.#readGlobalEnv(remoteId, 'huggingface')
    }

    return undefined
  }

  async getS3(remoteId: string): Promise<S3Credential | undefined> {
    const cred = await this.get(remoteId, 's3')
    return cred?.kind === 's3' ? cred : undefined
  }

  async getHuggingFace(remoteId: string): Promise<HuggingFaceCredential | undefined> {
    const cred = await this.get(remoteId, 'huggingface')
    return cred?.kind === 'huggingface' ? cred : undefined
  }

  async set(remoteId: string, credential: RemoteCredential): Promise<void> {
    if (remoteId.trim().length === 0) {
      throw new Error('INVALID_REMOTE_ID: remoteId must be a non-empty string')
    }
    const validated = parseCredentialRedacted(remoteId, credential, 'input')

    const doc = await this.#readFileDocument()
    const nextCredentials: Record<string, RemoteCredential> = {
      ...doc.credentials,
      [remoteId]: validated,
    }
    await this.#writeFileDocument({
      schemaVersion: 'clinmesh.remote-credentials.v1',
      credentials: nextCredentials,
    })
  }

  async delete(remoteId: string): Promise<boolean> {
    const doc = await this.#readFileDocument()
    if (!Object.prototype.hasOwnProperty.call(doc.credentials, remoteId)) {
      return false
    }
    const nextCredentials: Record<string, RemoteCredential> = {}
    for (const [key, value] of Object.entries(doc.credentials)) {
      if (key !== remoteId) nextCredentials[key] = value
    }
    await this.#writeFileDocument({
      schemaVersion: 'clinmesh.remote-credentials.v1',
      credentials: nextCredentials,
    })
    return true
  }

  async listStoredRemoteIds(): Promise<string[]> {
    const doc = await this.#readFileDocument()
    return Object.keys(doc.credentials).toSorted()
  }

  async has(remoteId: string, expectedKind?: RemoteCredentialKind): Promise<boolean> {
    return (await this.get(remoteId, expectedKind)) !== undefined
  }

  toJSON(): { readonly filePath: string; readonly redacted: true } {
    return {
      filePath: this.filePath,
      redacted: true,
    }
  }

  [INSPECT_CUSTOM](): string {
    return `RemoteCredentialStore { filePath: ${JSON.stringify(this.filePath)}, credentials: "[REDACTED]" }`
  }
}
