import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  credentialProviderKindSchema,
  type CredentialProviderKind,
  type LlmCredentialStatus,
  type LlmCredentialUpsertRequest,
  type ServerCredentialsStatusResponse,
  type VoiceCredentialStatus,
  type VoiceCredentialUpsertRequest,
  type WorldMode,
} from '@clinmesh/contracts/runtime-assembly'
import { z } from 'zod'
import { replaceFileSync } from './runtime-assembly.ts'
import { createPortToken } from './unit-of-work.ts'

export const DEFAULT_SERVER_CREDENTIALS_FILENAME = 'server-credentials.enc.json'
export const DEFAULT_SANDBOX_MASTER_KEY_FILENAME = '.dev-credential-master-key'
const MINIMUM_MASTER_KEY_LENGTH = 32
const FILE_SCHEMA_VERSION = 'clinmesh.server-credentials.v1' as const
const HKDF_SALT = Buffer.from('clinmesh-credential-store-v1', 'utf8')
const HKDF_INFO = Buffer.from('aes-256-gcm-encryption', 'utf8')
const KEY_VERSION_LABEL = Buffer.from('clinmesh-key-version-id', 'utf8')
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom')

export type CredentialStoreErrorCode =
  | 'CREDENTIAL_MASTER_KEY_REQUIRED'
  | 'CREDENTIAL_MASTER_KEY_INVALID'
  | 'CREDENTIAL_MASTER_KEY_MISMATCH'
  | 'CREDENTIAL_STORE_CORRUPT'

export class CredentialStoreError extends Error {
  readonly code: CredentialStoreErrorCode
  readonly status: 400 | 500 | 503

  constructor(code: CredentialStoreErrorCode, message: string) {
    super(message)
    this.name = 'CredentialStoreError'
    this.code = code
    this.status = code === 'CREDENTIAL_MASTER_KEY_INVALID'
      ? 400
      : code === 'CREDENTIAL_MASTER_KEY_REQUIRED'
        ? 503
        : 500
  }
}

interface DerivedMasterKey {
  readonly keyVersion: string
  readonly keyBytes: Buffer
}

function deriveMasterKey(rawKey: string, label: string): DerivedMasterKey {
  const trimmed = rawKey.trim()
  if (trimmed.length < MINIMUM_MASTER_KEY_LENGTH) {
    throw new CredentialStoreError(
      'CREDENTIAL_MASTER_KEY_INVALID',
      `${label} must be at least ${MINIMUM_MASTER_KEY_LENGTH} characters`,
    )
  }
  const derived = hkdfSync('sha256', Buffer.from(trimmed, 'utf8'), HKDF_SALT, HKDF_INFO, 32)
  const keyBytes = Buffer.from(derived)
  const fingerprint = createHmac('sha256', keyBytes).update(KEY_VERSION_LABEL).digest('hex').slice(0, 16)
  return {
    keyVersion: `kv1-${fingerprint}`,
    keyBytes,
  }
}

const encryptedEntrySchema = z.object({
  keyVersion: z.string().trim().min(1).max(64),
  alg: z.literal('aes-256-gcm'),
  iv: z.string().min(1),
  authTag: z.string().min(1),
  ciphertext: z.string().min(1),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

const credentialFileSchema = z.object({
  schemaVersion: z.literal(FILE_SCHEMA_VERSION),
  activeKeyVersion: z.string().trim().min(1).max(64),
  updatedAt: z.iso.datetime({ offset: true }),
  entries: z.record(z.string(), encryptedEntrySchema),
}).strict()

type EncryptedCredentialFile = z.infer<typeof credentialFileSchema>
type EncryptedCredentialEntry = z.infer<typeof encryptedEntrySchema>

const llmStoredPayloadSchema = z.object({
  kind: z.literal('llm'),
  provider: credentialProviderKindSchema,
  apiKey: z.string().min(1).max(2_048),
  baseUrl: z.string().max(500).optional(),
}).strict()

const voiceStoredPayloadSchema = z.object({
  kind: z.literal('voice'),
  apiKey: z.string().min(1).max(2_048),
  workspace: z.string().max(128).optional(),
}).strict()

const storedPayloadSchema = z.discriminatedUnion('kind', [
  llmStoredPayloadSchema,
  voiceStoredPayloadSchema,
])

type StoredCredentialPayload = z.infer<typeof storedPayloadSchema>

export interface LlmStoredCredential {
  readonly provider: CredentialProviderKind
  readonly apiKey: string
  readonly baseUrl?: string | undefined
  readonly updatedAt: string
}

export interface VoiceStoredCredential {
  readonly apiKey: string
  readonly workspace?: string | undefined
  readonly updatedAt: string
}

export interface CredentialReencryptResult {
  readonly filePath: string
  readonly activeKeyVersion: string
  readonly totalEntries: number
  readonly reencryptedCount: number
  readonly alreadyCurrentCount: number
}

export interface ServerCredentialStorePort {
  readonly filePath: string
  readonly worldMode: WorldMode
  hasMasterKey(): boolean
  exists(): boolean
  getActiveKeyVersion(): string | undefined
  assertReadyForDecryption(featureName: string): void
  getLlmCredential(actorId: string, provider: CredentialProviderKind): LlmStoredCredential | undefined
  setLlmCredential(actorId: string, input: LlmCredentialUpsertRequest): LlmCredentialStatus
  deleteLlmCredential(actorId: string, provider: CredentialProviderKind): boolean
  getVoiceCredential(actorId: string): VoiceStoredCredential | undefined
  setVoiceCredential(actorId: string, input: VoiceCredentialUpsertRequest): VoiceCredentialStatus
  deleteVoiceCredential(actorId: string): boolean
  getActorCredentialStatus(actorId: string): ServerCredentialsStatusResponse
  reencrypt(): CredentialReencryptResult
}

export function maskCredentialPreview(secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length <= 4) return '****'
  return `****${trimmed.slice(-4)}`
}

function buildAad(entryKey: string): Buffer {
  return Buffer.from(`${FILE_SCHEMA_VERSION}:${entryKey}`, 'utf8')
}

function encryptPayload(
  entryKey: string,
  payload: StoredCredentialPayload,
  key: DerivedMasterKey,
  updatedAt: string,
): EncryptedCredentialEntry {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key.keyBytes, iv)
  cipher.setAAD(buildAad(entryKey))
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()
  return {
    keyVersion: key.keyVersion,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt,
  }
}

function decryptEntry(
  entryKey: string,
  entry: EncryptedCredentialEntry,
  keyRingByVersion: ReadonlyMap<string, DerivedMasterKey>,
): StoredCredentialPayload {
  const key = keyRingByVersion.get(entry.keyVersion)
  if (key === undefined) {
    throw new CredentialStoreError(
      'CREDENTIAL_MASTER_KEY_MISMATCH',
      `Credential master key mismatch: no configured master key matches version "${entry.keyVersion}"`,
    )
  }
  try {
    const iv = Buffer.from(entry.iv, 'base64')
    const authTag = Buffer.from(entry.authTag, 'base64')
    const ciphertext = Buffer.from(entry.ciphertext, 'base64')
    if (iv.byteLength !== 12 || authTag.byteLength !== 16) {
      throw new CredentialStoreError(
        'CREDENTIAL_STORE_CORRUPT',
        'Encrypted credential entry envelope is malformed',
      )
    }
    const decipher = createDecipheriv('aes-256-gcm', key.keyBytes, iv)
    decipher.setAAD(buildAad(entryKey))
    decipher.setAuthTag(authTag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    const parsedJson: unknown = JSON.parse(decrypted.toString('utf8'))
    const validated = storedPayloadSchema.safeParse(parsedJson)
    if (!validated.success) {
      throw new CredentialStoreError(
        'CREDENTIAL_STORE_CORRUPT',
        'Decrypted credential payload failed schema validation',
      )
    }
    return validated.data
  } catch (error) {
    if (error instanceof CredentialStoreError) throw error
    throw new CredentialStoreError(
      'CREDENTIAL_MASTER_KEY_MISMATCH',
      `Failed to decrypt server credential entry with key version "${entry.keyVersion}"`,
    )
  }
}

function writeAtomicSecureFile(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tempPath, 0o600)
    } catch {
      // Best-effort permission enforcement on platforms without POSIX chmod.
    }
    replaceFileSync(tempPath, filePath)
    try {
      chmodSync(filePath, 0o600)
    } catch {
      // Best-effort permission enforcement on platforms without POSIX chmod.
    }
  } catch (error) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // Ignore cleanup errors.
    }
    throw error
  }
}

function resolveOrBootstrapSandboxMasterKey(runtimeDataDir: string | undefined): string {
  if (runtimeDataDir === undefined) {
    return randomBytes(32).toString('hex')
  }
  const keyFilePath = join(resolve(runtimeDataDir), DEFAULT_SANDBOX_MASTER_KEY_FILENAME)
  if (existsSync(keyFilePath)) {
    const existing = readFileSync(keyFilePath, 'utf8').trim()
    if (existing.length >= MINIMUM_MASTER_KEY_LENGTH) {
      return existing
    }
  }
  const generated = randomBytes(32).toString('hex')
  writeAtomicSecureFile(keyFilePath, `${generated}\n`)
  return generated
}

export interface ServerCredentialStoreOptions {
  readonly worldMode: WorldMode
  readonly filePath?: string | undefined
  readonly runtimeDataDir?: string | undefined
  readonly masterKey?: string | undefined
  readonly previousMasterKeys?: readonly string[] | undefined
  /** Set false to disable sandbox auto-bootstrap when explicitly testing missing-key behavior. */
  readonly autoBootstrapSandboxKey?: boolean | undefined
  readonly now?: (() => Date) | undefined
}

export class ServerCredentialStore implements ServerCredentialStorePort {
  readonly filePath: string
  readonly worldMode: WorldMode
  readonly #activeKey: DerivedMasterKey | undefined
  readonly #keyRingByVersion = new Map<string, DerivedMasterKey>()
  readonly #now: () => Date

  constructor(options: ServerCredentialStoreOptions) {
    this.worldMode = options.worldMode
    const baseDir = options.runtimeDataDir !== undefined
      ? resolve(options.runtimeDataDir)
      : resolve(process.cwd(), '.data')
    this.filePath = resolve(options.filePath ?? join(baseDir, DEFAULT_SERVER_CREDENTIALS_FILENAME))
    this.#now = options.now ?? (() => new Date())

    const explicitMasterKey = options.masterKey?.trim()
    if (explicitMasterKey !== undefined && explicitMasterKey.length > 0) {
      const derived = deriveMasterKey(explicitMasterKey, 'CLINMESH_CREDENTIAL_MASTER_KEY')
      this.#activeKey = derived
      this.#keyRingByVersion.set(derived.keyVersion, derived)
    } else if (options.worldMode === 'sandbox' && options.autoBootstrapSandboxKey !== false) {
      const sandboxKey = resolveOrBootstrapSandboxMasterKey(options.runtimeDataDir)
      const derived = deriveMasterKey(sandboxKey, 'Sandbox auto-bootstrapped master key')
      this.#activeKey = derived
      this.#keyRingByVersion.set(derived.keyVersion, derived)
    } else {
      this.#activeKey = undefined
    }

    for (const rawPrev of options.previousMasterKeys ?? []) {
      const trimmed = rawPrev.trim()
      if (trimmed.length === 0) continue
      const derived = deriveMasterKey(trimmed, 'CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS')
      if (!this.#keyRingByVersion.has(derived.keyVersion)) {
        this.#keyRingByVersion.set(derived.keyVersion, derived)
      }
    }
  }

  hasMasterKey(): boolean {
    return this.#activeKey !== undefined
  }

  exists(): boolean {
    return existsSync(this.filePath)
  }

  getActiveKeyVersion(): string | undefined {
    return this.#activeKey?.keyVersion
  }

  #requireActiveKey(featureName = 'credential store'): DerivedMasterKey {
    if (this.#activeKey === undefined) {
      throw new CredentialStoreError(
        'CREDENTIAL_MASTER_KEY_REQUIRED',
        `CLINMESH_CREDENTIAL_MASTER_KEY is required in ${this.worldMode} mode before starting or using ${featureName}`,
      )
    }
    return this.#activeKey
  }

  #readFile(): EncryptedCredentialFile | undefined {
    if (!existsSync(this.filePath)) return undefined
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      throw new CredentialStoreError(
        'CREDENTIAL_STORE_CORRUPT',
        'Server credential store file could not be parsed as JSON',
      )
    }
    const parsed = credentialFileSchema.safeParse(parsedJson)
    if (!parsed.success) {
      throw new CredentialStoreError(
        'CREDENTIAL_STORE_CORRUPT',
        'Server credential store file failed schema validation',
      )
    }
    return parsed.data
  }

  #writeFile(file: EncryptedCredentialFile): void {
    const validated = credentialFileSchema.parse(file)
    writeAtomicSecureFile(this.filePath, `${JSON.stringify(validated, null, 2)}\n`)
  }

  assertReadyForDecryption(featureName: string): void {
    this.#requireActiveKey(featureName)
    const file = this.#readFile()
    if (file === undefined) return
    for (const [entryKey, entry] of Object.entries(file.entries)) {
      decryptEntry(entryKey, entry, this.#keyRingByVersion)
    }
  }

  #llmEntryKey(actorId: string, provider: CredentialProviderKind): string {
    return `llm:${actorId}:${provider}`
  }

  #voiceEntryKey(actorId: string): string {
    return `voice:${actorId}`
  }

  getLlmCredential(actorId: string, provider: CredentialProviderKind): LlmStoredCredential | undefined {
    const file = this.#readFile()
    if (file === undefined) return undefined
    const entryKey = this.#llmEntryKey(actorId, provider)
    const entry = Object.prototype.hasOwnProperty.call(file.entries, entryKey)
      ? file.entries[entryKey]
      : undefined
    if (entry === undefined) return undefined
    this.#requireActiveKey('LLM credential decryption')
    const payload = decryptEntry(entryKey, entry, this.#keyRingByVersion)
    if (payload.kind !== 'llm') {
      throw new CredentialStoreError('CREDENTIAL_STORE_CORRUPT', 'Unexpected credential kind for LLM entry')
    }
    return {
      provider: payload.provider,
      apiKey: payload.apiKey,
      ...(payload.baseUrl === undefined ? {} : { baseUrl: payload.baseUrl }),
      updatedAt: entry.updatedAt,
    }
  }

  setLlmCredential(actorId: string, input: LlmCredentialUpsertRequest): LlmCredentialStatus {
    const activeKey = this.#requireActiveKey('LLM credential storage')
    const nowIso = this.#now().toISOString()
    const existing = this.#readFile()
    const entryKey = this.#llmEntryKey(actorId, input.provider)
    const trimmedBaseUrl = input.baseUrl?.trim()
    const encrypted = encryptPayload(
      entryKey,
      {
        kind: 'llm',
        provider: input.provider,
        apiKey: input.apiKey.trim(),
        ...(trimmedBaseUrl !== undefined && trimmedBaseUrl.length > 0 ? { baseUrl: trimmedBaseUrl } : {}),
      },
      activeKey,
      nowIso,
    )
    this.#writeFile({
      schemaVersion: FILE_SCHEMA_VERSION,
      activeKeyVersion: activeKey.keyVersion,
      updatedAt: nowIso,
      entries: {
        ...existing?.entries,
        [entryKey]: encrypted,
      },
    })
    return {
      provider: input.provider,
      configured: true,
      keyPreview: maskCredentialPreview(input.apiKey),
      baseUrl: trimmedBaseUrl !== undefined && trimmedBaseUrl.length > 0 ? trimmedBaseUrl : null,
      updatedAt: nowIso,
    }
  }

  deleteLlmCredential(actorId: string, provider: CredentialProviderKind): boolean {
    const activeKey = this.#requireActiveKey('LLM credential deletion')
    const existing = this.#readFile()
    if (existing === undefined) return false
    const entryKey = this.#llmEntryKey(actorId, provider)
    if (!Object.prototype.hasOwnProperty.call(existing.entries, entryKey)) {
      return false
    }
    const nextEntries: Record<string, EncryptedCredentialEntry> = {}
    for (const [k, v] of Object.entries(existing.entries)) {
      if (k !== entryKey) nextEntries[k] = v
    }
    this.#writeFile({
      schemaVersion: FILE_SCHEMA_VERSION,
      activeKeyVersion: activeKey.keyVersion,
      updatedAt: this.#now().toISOString(),
      entries: nextEntries,
    })
    return true
  }

  getVoiceCredential(actorId: string): VoiceStoredCredential | undefined {
    const file = this.#readFile()
    if (file === undefined) return undefined
    const entryKey = this.#voiceEntryKey(actorId)
    const entry = Object.prototype.hasOwnProperty.call(file.entries, entryKey)
      ? file.entries[entryKey]
      : undefined
    if (entry === undefined) return undefined
    this.#requireActiveKey('voice credential decryption')
    const payload = decryptEntry(entryKey, entry, this.#keyRingByVersion)
    if (payload.kind !== 'voice') {
      throw new CredentialStoreError('CREDENTIAL_STORE_CORRUPT', 'Unexpected credential kind for voice entry')
    }
    return {
      apiKey: payload.apiKey,
      ...(payload.workspace === undefined ? {} : { workspace: payload.workspace }),
      updatedAt: entry.updatedAt,
    }
  }

  setVoiceCredential(actorId: string, input: VoiceCredentialUpsertRequest): VoiceCredentialStatus {
    const activeKey = this.#requireActiveKey('voice credential storage')
    const nowIso = this.#now().toISOString()
    const existing = this.#readFile()
    const entryKey = this.#voiceEntryKey(actorId)
    const trimmedWorkspace = input.workspace?.trim()
    const encrypted = encryptPayload(
      entryKey,
      {
        kind: 'voice',
        apiKey: input.apiKey.trim(),
        ...(trimmedWorkspace !== undefined && trimmedWorkspace.length > 0 ? { workspace: trimmedWorkspace } : {}),
      },
      activeKey,
      nowIso,
    )
    this.#writeFile({
      schemaVersion: FILE_SCHEMA_VERSION,
      activeKeyVersion: activeKey.keyVersion,
      updatedAt: nowIso,
      entries: {
        ...existing?.entries,
        [entryKey]: encrypted,
      },
    })
    return {
      configured: true,
      keyPreview: maskCredentialPreview(input.apiKey),
      workspace: trimmedWorkspace !== undefined && trimmedWorkspace.length > 0 ? trimmedWorkspace : null,
      updatedAt: nowIso,
    }
  }

  deleteVoiceCredential(actorId: string): boolean {
    const activeKey = this.#requireActiveKey('voice credential deletion')
    const existing = this.#readFile()
    if (existing === undefined) return false
    const entryKey = this.#voiceEntryKey(actorId)
    if (!Object.prototype.hasOwnProperty.call(existing.entries, entryKey)) {
      return false
    }
    const nextEntries: Record<string, EncryptedCredentialEntry> = {}
    for (const [k, v] of Object.entries(existing.entries)) {
      if (k !== entryKey) nextEntries[k] = v
    }
    this.#writeFile({
      schemaVersion: FILE_SCHEMA_VERSION,
      activeKeyVersion: activeKey.keyVersion,
      updatedAt: this.#now().toISOString(),
      entries: nextEntries,
    })
    return true
  }

  getActorCredentialStatus(actorId: string): ServerCredentialsStatusResponse {
    const providers: readonly CredentialProviderKind[] = ['openai-compatible', 'anthropic', 'gemini']
    const llm = {} as Record<CredentialProviderKind, LlmCredentialStatus>
    for (const provider of providers) {
      const stored = this.getLlmCredential(actorId, provider)
      llm[provider] = stored === undefined
        ? { provider, configured: false, keyPreview: null, baseUrl: null, updatedAt: null }
        : {
            provider,
            configured: true,
            keyPreview: maskCredentialPreview(stored.apiKey),
            baseUrl: stored.baseUrl ?? null,
            updatedAt: stored.updatedAt,
          }
    }
    const voiceStored = this.getVoiceCredential(actorId)
    const voice: VoiceCredentialStatus = voiceStored === undefined
      ? { configured: false, keyPreview: null, workspace: null, updatedAt: null }
      : {
          configured: true,
          keyPreview: maskCredentialPreview(voiceStored.apiKey),
          workspace: voiceStored.workspace ?? null,
          updatedAt: voiceStored.updatedAt,
        }
    return { llm, voice }
  }

  reencrypt(): CredentialReencryptResult {
    const activeKey = this.#requireActiveKey('credential store re-encryption')
    const existing = this.#readFile()
    if (existing === undefined) {
      return {
        filePath: this.filePath,
        activeKeyVersion: activeKey.keyVersion,
        totalEntries: 0,
        reencryptedCount: 0,
        alreadyCurrentCount: 0,
      }
    }

    const nowIso = this.#now().toISOString()
    const nextEntries: Record<string, EncryptedCredentialEntry> = {}
    let reencryptedCount = 0
    let alreadyCurrentCount = 0

    // Decrypt and verify ALL entries before writing anything so mismatch never mutates the file.
    for (const [entryKey, entry] of Object.entries(existing.entries)) {
      const decrypted = decryptEntry(entryKey, entry, this.#keyRingByVersion)
      if (entry.keyVersion === activeKey.keyVersion) {
        alreadyCurrentCount += 1
        nextEntries[entryKey] = entry
      } else {
        reencryptedCount += 1
        nextEntries[entryKey] = encryptPayload(entryKey, decrypted, activeKey, nowIso)
      }
    }

    this.#writeFile({
      schemaVersion: FILE_SCHEMA_VERSION,
      activeKeyVersion: activeKey.keyVersion,
      updatedAt: nowIso,
      entries: nextEntries,
    })

    return {
      filePath: this.filePath,
      activeKeyVersion: activeKey.keyVersion,
      totalEntries: Object.keys(nextEntries).length,
      reencryptedCount,
      alreadyCurrentCount,
    }
  }

  toJSON(): { readonly filePath: string; readonly worldMode: WorldMode; readonly redacted: true } {
    return {
      filePath: this.filePath,
      worldMode: this.worldMode,
      redacted: true,
    }
  }

  [INSPECT_CUSTOM](): string {
    return `ServerCredentialStore { filePath: ${JSON.stringify(this.filePath)}, worldMode: ${JSON.stringify(this.worldMode)}, secrets: "[REDACTED]" }`
  }
}

export const SERVER_CREDENTIAL_STORE_PORT = createPortToken<ServerCredentialStorePort>(
  'kernel.credential-store',
  {
    description: 'Encrypted server-side credential file store with master key rotation',
  },
)
