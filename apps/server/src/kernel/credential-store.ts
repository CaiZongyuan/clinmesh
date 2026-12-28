import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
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
export const DEFAULT_DEVELOPMENT_ENV_FILENAME = 'development.env'
const MINIMUM_MASTER_KEY_LENGTH = 32
const FILE_SCHEMA_VERSION = 'clinmesh.server-credentials.v1' as const
const HKDF_SALT = Buffer.from('clinmesh-credential-store-v1', 'utf8')
const HKDF_INFO = Buffer.from('aes-256-gcm-encryption', 'utf8')
const KEY_VERSION_LABEL = Buffer.from('clinmesh-key-version-id', 'utf8')
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom')
const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const DEFAULT_LOCK_RETRY_BASE_MS = 10
const DEFAULT_LOCK_RETRY_MAX_MS = 100
const DEFAULT_STALE_LOCK_MS = 30_000
const UNPARSEABLE_LOCK_GRACE_MS = 2_000
const MAX_OPTIMISTIC_CONFLICT_RETRIES = 3
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(delayMs: number): void {
  if (delayMs <= 0) return
  Atomics.wait(SLEEP_ARRAY, 0, 0, delayMs)
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (getErrnoCode(error) === 'ESRCH') {
      return false
    }
    return true
  }
}

export type CredentialStoreErrorCode =
  | 'CREDENTIAL_MASTER_KEY_REQUIRED'
  | 'CREDENTIAL_MASTER_KEY_INVALID'
  | 'CREDENTIAL_MASTER_KEY_MISMATCH'
  | 'CREDENTIAL_STORE_CORRUPT'
  | 'CREDENTIAL_STORE_LOCK_TIMEOUT'
  | 'CREDENTIAL_STORE_CONFLICT'

export class CredentialStoreError extends Error {
  readonly code: CredentialStoreErrorCode
  readonly status: 400 | 409 | 500 | 503

  constructor(code: CredentialStoreErrorCode, message: string) {
    super(message)
    this.name = 'CredentialStoreError'
    this.code = code
    this.status = code === 'CREDENTIAL_MASTER_KEY_INVALID'
      ? 400
      : code === 'CREDENTIAL_STORE_CONFLICT'
        ? 409
        : code === 'CREDENTIAL_MASTER_KEY_REQUIRED' || code === 'CREDENTIAL_STORE_LOCK_TIMEOUT'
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
  findSharedVoiceCredential?(): VoiceStoredCredential | undefined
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

function readSecureTextFileIfRegular(filePath: string): string | undefined {
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return undefined
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return undefined
    return readFileSync(fd, 'utf8')
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

function readDevelopmentEnvMasterKey(runtimeDataDir: string): string | undefined {
  const raw = readSecureTextFileIfRegular(join(resolve(runtimeDataDir), DEFAULT_DEVELOPMENT_ENV_FILENAME))
  if (raw === undefined) return undefined
  try {
    const parsed = parseEnv(raw)
    const key = parsed.CLINMESH_CREDENTIAL_MASTER_KEY?.trim()
    return key !== undefined && key.length >= MINIMUM_MASTER_KEY_LENGTH ? key : undefined
  } catch {
    return undefined
  }
}

function readLegacySandboxMasterKey(runtimeDataDir: string): string | undefined {
  const raw = readSecureTextFileIfRegular(join(resolve(runtimeDataDir), DEFAULT_SANDBOX_MASTER_KEY_FILENAME))
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed.length >= MINIMUM_MASTER_KEY_LENGTH ? trimmed : undefined
}

function peekExistingCredentialKeyVersions(filePath: string): {
  readonly exists: boolean
  readonly activeKeyVersion?: string | undefined
  readonly entryKeyVersions: ReadonlySet<string>
} {
  const snapshot = captureCredentialFileSnapshot(filePath)
  if (!snapshot.exists || snapshot.rawText === undefined) {
    return { exists: false, entryKeyVersions: new Set() }
  }
  try {
    const parsed = parseCredentialFileText(snapshot.rawText)
    const entryKeyVersions = new Set<string>()
    for (const entry of Object.values(parsed.entries)) {
      entryKeyVersions.add(entry.keyVersion)
    }
    return {
      exists: true,
      activeKeyVersion: parsed.activeKeyVersion,
      entryKeyVersions,
    }
  } catch {
    return { exists: true, entryKeyVersions: new Set() }
  }
}

export type SandboxMasterKeySource = 'development-env' | 'legacy-key-file' | 'generated'

export interface SandboxMasterKeySelection {
  readonly activeKey?: DerivedMasterKey | undefined
  readonly activeRawKey?: string | undefined
  readonly source?: SandboxMasterKeySource | undefined
  readonly additionalKeys: readonly DerivedMasterKey[]
  readonly mismatchExpectedVersion?: string | undefined
}

export function resolveSandboxMasterKeySelection(options: {
  readonly runtimeDataDir?: string | undefined
  readonly filePath: string
  readonly allowGenerate: boolean
}): SandboxMasterKeySelection {
  const existingFile = peekExistingCredentialKeyVersions(options.filePath)

  if (options.runtimeDataDir === undefined) {
    if (!options.allowGenerate || existingFile.exists) {
      return {
        additionalKeys: [],
        ...(existingFile.exists && existingFile.activeKeyVersion !== undefined
          ? { mismatchExpectedVersion: existingFile.activeKeyVersion }
          : {}),
      }
    }
    const generated = randomBytes(32).toString('hex')
    const derived = deriveMasterKey(generated, 'Sandbox ephemeral master key')
    return {
      activeKey: derived,
      activeRawKey: generated,
      source: 'generated',
      additionalKeys: [],
    }
  }

  const candidates: Array<{
    readonly source: Exclude<SandboxMasterKeySource, 'generated'>
    readonly rawKey: string
    readonly derived: DerivedMasterKey
  }> = []
  const seenVersions = new Set<string>()
  const pushCandidate = (
    source: Exclude<SandboxMasterKeySource, 'generated'>,
    rawKey: string | undefined,
    label: string,
  ): void => {
    if (rawKey === undefined) return
    const derived = deriveMasterKey(rawKey, label)
    if (seenVersions.has(derived.keyVersion)) return
    seenVersions.add(derived.keyVersion)
    candidates.push({ source, rawKey, derived })
  }

  pushCandidate('development-env', readDevelopmentEnvMasterKey(options.runtimeDataDir), 'Sandbox development.env master key')
  pushCandidate('legacy-key-file', readLegacySandboxMasterKey(options.runtimeDataDir), 'Sandbox legacy master key file')

  if (existingFile.exists) {
    const matched = candidates.find(candidate => candidate.derived.keyVersion === existingFile.activeKeyVersion)
      ?? candidates.find(candidate => existingFile.entryKeyVersions.has(candidate.derived.keyVersion))
    if (matched !== undefined) {
      return {
        activeKey: matched.derived,
        activeRawKey: matched.rawKey,
        source: matched.source,
        additionalKeys: candidates
          .filter(candidate => candidate.derived.keyVersion !== matched.derived.keyVersion)
          .map(candidate => candidate.derived),
      }
    }
    // 已有加密凭据库但任何候选主密钥都不匹配时，绝不静默生成新的 .dev-credential-master-key 覆盖或污染现场。
    return {
      additionalKeys: candidates.map(candidate => candidate.derived),
      ...(existingFile.activeKeyVersion !== undefined
        ? { mismatchExpectedVersion: existingFile.activeKeyVersion }
        : {}),
    }
  }

  if (candidates.length > 0) {
    const first = candidates[0]!
    return {
      activeKey: first.derived,
      activeRawKey: first.rawKey,
      source: first.source,
      additionalKeys: candidates.slice(1).map(candidate => candidate.derived),
    }
  }

  if (!options.allowGenerate) {
    return { additionalKeys: [] }
  }

  const keyFilePath = join(resolve(options.runtimeDataDir), DEFAULT_SANDBOX_MASTER_KEY_FILENAME)
  const generated = randomBytes(32).toString('hex')
  writeAtomicSecureFile(keyFilePath, `${generated}\n`)
  const derived = deriveMasterKey(generated, 'Sandbox auto-bootstrapped master key')
  return {
    activeKey: derived,
    activeRawKey: generated,
    source: 'generated',
    additionalKeys: [],
  }
}

interface CredentialFileSnapshot {
  readonly exists: boolean
  readonly rawText: string | undefined
  readonly fingerprint: string
}

function captureCredentialFileSnapshot(filePath: string): CredentialFileSnapshot {
  try {
    const stat = statSync(filePath, { bigint: true })
    const rawBuffer = readFileSync(filePath)
    const digest = createHash('sha256').update(rawBuffer).digest('hex')
    return {
      exists: true,
      rawText: rawBuffer.toString('utf8'),
      fingerprint: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${digest}`,
    }
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return {
        exists: false,
        rawText: undefined,
        fingerprint: 'missing',
      }
    }
    throw error
  }
}

function parseCredentialFileText(rawText: string): EncryptedCredentialFile {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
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

const lockFileMetadataSchema = z.object({
  pid: z.number().int().positive(),
  token: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
})

function acquireCredentialFileLock(
  lockPath: string,
  options: { readonly lockTimeoutMs: number; readonly staleLockMs: number },
): () => void {
  mkdirSync(dirname(lockPath), { recursive: true })
  const token = randomUUID()
  const deadline = Date.now() + Math.max(0, options.lockTimeoutMs)
  let attempt = 0

  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        const metadata = `${JSON.stringify({
          pid: process.pid,
          token,
          createdAt: new Date().toISOString(),
        })}\n`
        writeSync(fd, metadata, undefined, 'utf8')
      } finally {
        closeSync(fd)
      }
      try {
        chmodSync(lockPath, 0o600)
      } catch {
        // Best-effort permission enforcement on platforms without POSIX chmod.
      }
      return () => {
        try {
          const current = readFileSync(lockPath, 'utf8')
          const parsed = lockFileMetadataSchema.safeParse(JSON.parse(current))
          if (parsed.success && parsed.data.token === token) {
            rmSync(lockPath, { force: true })
          }
        } catch {
          // Lock already cleaned up or replaced.
        }
      }
    } catch (error) {
      if (getErrnoCode(error) !== 'EEXIST') {
        throw error
      }
    }

    // 检查是否属于已退出进程遗留的陈旧锁文件，避免崩溃后永久阻塞。
    let clearedStale = false
    try {
      const stat = statSync(lockPath, { bigint: true })
      const ageMs = Date.now() - Number(stat.mtimeMs)
      const raw = readFileSync(lockPath, 'utf8')
      let parsedMeta: z.infer<typeof lockFileMetadataSchema> | undefined
      try {
        const candidate = lockFileMetadataSchema.safeParse(JSON.parse(raw))
        if (candidate.success) parsedMeta = candidate.data
      } catch {
        parsedMeta = undefined
      }

      const ownerDead = parsedMeta !== undefined
        && parsedMeta.pid !== process.pid
        && !isProcessAlive(parsedMeta.pid)
      const staleUnparseable = parsedMeta === undefined && ageMs >= UNPARSEABLE_LOCK_GRACE_MS
      const staleByAgeAndDead = parsedMeta !== undefined
        && Date.now() - Date.parse(parsedMeta.createdAt) >= options.staleLockMs
        && parsedMeta.pid !== process.pid
        && !isProcessAlive(parsedMeta.pid)

      if (ownerDead || staleUnparseable || staleByAgeAndDead) {
        const verifyStat = statSync(lockPath, { bigint: true })
        if (verifyStat.ino === stat.ino && verifyStat.mtimeNs === stat.mtimeNs) {
          rmSync(lockPath, { force: true })
          clearedStale = true
        }
      }
    } catch (error) {
      if (getErrnoCode(error) === 'ENOENT') {
        clearedStale = true
      }
    }

    if (clearedStale) {
      continue
    }

    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw new CredentialStoreError(
        'CREDENTIAL_STORE_LOCK_TIMEOUT',
        `Timed out waiting to acquire exclusive lock for credential store "${lockPath}"`,
      )
    }

    const backoffMs = Math.min(
      DEFAULT_LOCK_RETRY_MAX_MS,
      DEFAULT_LOCK_RETRY_BASE_MS * (2 ** Math.min(attempt, 4)),
    ) + (attempt % 5) * 3
    attempt += 1
    sleepSync(Math.min(backoffMs, remainingMs))
  }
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
  readonly lockTimeoutMs?: number | undefined
  readonly staleLockMs?: number | undefined
}

export class ServerCredentialStore implements ServerCredentialStorePort {
  readonly filePath: string
  readonly worldMode: WorldMode
  readonly #activeKey: DerivedMasterKey | undefined
  readonly #mismatchExpectedVersion: string | undefined
  readonly #keyRingByVersion = new Map<string, DerivedMasterKey>()
  readonly #now: () => Date
  readonly #lockTimeoutMs: number
  readonly #staleLockMs: number

  constructor(options: ServerCredentialStoreOptions) {
    this.worldMode = options.worldMode
    const baseDir = options.runtimeDataDir !== undefined
      ? resolve(options.runtimeDataDir)
      : resolve(process.cwd(), '.data')
    this.filePath = resolve(options.filePath ?? join(baseDir, DEFAULT_SERVER_CREDENTIALS_FILENAME))
    this.#now = options.now ?? (() => new Date())
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
    this.#staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS

    const explicitMasterKey = options.masterKey?.trim()
    if (explicitMasterKey !== undefined && explicitMasterKey.length > 0) {
      const derived = deriveMasterKey(explicitMasterKey, 'CLINMESH_CREDENTIAL_MASTER_KEY')
      this.#activeKey = derived
      this.#mismatchExpectedVersion = undefined
      this.#keyRingByVersion.set(derived.keyVersion, derived)
    } else if (options.worldMode === 'sandbox' && options.autoBootstrapSandboxKey !== false) {
      const selection = resolveSandboxMasterKeySelection({
        runtimeDataDir: options.runtimeDataDir,
        filePath: this.filePath,
        allowGenerate: true,
      })
      this.#activeKey = selection.activeKey
      this.#mismatchExpectedVersion = selection.mismatchExpectedVersion
      if (selection.activeKey !== undefined) {
        this.#keyRingByVersion.set(selection.activeKey.keyVersion, selection.activeKey)
      }
      for (const extra of selection.additionalKeys) {
        if (!this.#keyRingByVersion.has(extra.keyVersion)) {
          this.#keyRingByVersion.set(extra.keyVersion, extra)
        }
      }
    } else {
      this.#activeKey = undefined
      this.#mismatchExpectedVersion = undefined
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
      if (this.#mismatchExpectedVersion !== undefined) {
        throw new CredentialStoreError(
          'CREDENTIAL_MASTER_KEY_MISMATCH',
          `Existing credential store requires master key version "${this.#mismatchExpectedVersion}" before using ${featureName}. Set CLINMESH_CREDENTIAL_MASTER_KEY (or restore matching .data/development.env / .data/.dev-credential-master-key); refusing to generate a conflicting key.`,
        )
      }
      throw new CredentialStoreError(
        'CREDENTIAL_MASTER_KEY_REQUIRED',
        `CLINMESH_CREDENTIAL_MASTER_KEY is required in ${this.worldMode} mode before starting or using ${featureName}`,
      )
    }
    return this.#activeKey
  }

  #readFile(): EncryptedCredentialFile | undefined {
    const snapshot = captureCredentialFileSnapshot(this.filePath)
    if (!snapshot.exists || snapshot.rawText === undefined) return undefined
    return parseCredentialFileText(snapshot.rawText)
  }

  #mutateFileLocked<T>(
    mutator: (existing: EncryptedCredentialFile | undefined) => {
      readonly nextFile?: EncryptedCredentialFile | undefined
      readonly result: T
    },
  ): T {
    const releaseLock = acquireCredentialFileLock(`${this.filePath}.lock`, {
      lockTimeoutMs: this.#lockTimeoutMs,
      staleLockMs: this.#staleLockMs,
    })
    try {
      for (let attempt = 0; attempt < MAX_OPTIMISTIC_CONFLICT_RETRIES; attempt += 1) {
        const beforeSnapshot = captureCredentialFileSnapshot(this.filePath)
        const existing = beforeSnapshot.exists && beforeSnapshot.rawText !== undefined
          ? parseCredentialFileText(beforeSnapshot.rawText)
          : undefined
        const { nextFile, result } = mutator(existing)
        if (nextFile === undefined) {
          return result
        }
        const validated = credentialFileSchema.parse(nextFile)
        const verifySnapshot = captureCredentialFileSnapshot(this.filePath)
        if (verifySnapshot.fingerprint !== beforeSnapshot.fingerprint) {
          continue
        }
        writeAtomicSecureFile(this.filePath, `${JSON.stringify(validated, null, 2)}\n`)
        return result
      }
      throw new CredentialStoreError(
        'CREDENTIAL_STORE_CONFLICT',
        'Credential store file changed concurrently before commit after bounded retries',
      )
    } finally {
      releaseLock()
    }
  }

  assertReadyForDecryption(featureName: string): void {
    if (this.worldMode === 'sandbox' && this.#activeKey === undefined && this.#mismatchExpectedVersion === undefined) {
      this.#readFile()
    }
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
    const entryKey = this.#llmEntryKey(actorId, input.provider)
    const trimmedBaseUrl = input.baseUrl?.trim()
    return this.#mutateFileLocked((existing) => {
      const nowIso = this.#now().toISOString()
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
      return {
        nextFile: {
          schemaVersion: FILE_SCHEMA_VERSION,
          activeKeyVersion: activeKey.keyVersion,
          updatedAt: nowIso,
          entries: {
            ...existing?.entries,
            [entryKey]: encrypted,
          },
        },
        result: {
          provider: input.provider,
          configured: true,
          keyPreview: maskCredentialPreview(input.apiKey),
          baseUrl: trimmedBaseUrl !== undefined && trimmedBaseUrl.length > 0 ? trimmedBaseUrl : null,
          updatedAt: nowIso,
        },
      }
    })
  }

  deleteLlmCredential(actorId: string, provider: CredentialProviderKind): boolean {
    const activeKey = this.#requireActiveKey('LLM credential deletion')
    const entryKey = this.#llmEntryKey(actorId, provider)
    return this.#mutateFileLocked((existing) => {
      if (existing === undefined || !Object.prototype.hasOwnProperty.call(existing.entries, entryKey)) {
        return { result: false }
      }
      const nextEntries: Record<string, EncryptedCredentialEntry> = {}
      for (const [k, v] of Object.entries(existing.entries)) {
        if (k !== entryKey) nextEntries[k] = v
      }
      return {
        nextFile: {
          schemaVersion: FILE_SCHEMA_VERSION,
          activeKeyVersion: activeKey.keyVersion,
          updatedAt: this.#now().toISOString(),
          entries: nextEntries,
        },
        result: true,
      }
    })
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

  findSharedVoiceCredential(): VoiceStoredCredential | undefined {
    const file = this.#readFile()
    if (file === undefined) return undefined
    const adminKey = this.#voiceEntryKey('actor-administrator')
    if (!Object.prototype.hasOwnProperty.call(file.entries, adminKey)) {
      return undefined
    }
    return this.getVoiceCredential('actor-administrator')
  }

  setVoiceCredential(actorId: string, input: VoiceCredentialUpsertRequest): VoiceCredentialStatus {
    const activeKey = this.#requireActiveKey('voice credential storage')
    const entryKey = this.#voiceEntryKey(actorId)
    const trimmedWorkspace = input.workspace?.trim()
    return this.#mutateFileLocked((existing) => {
      const nowIso = this.#now().toISOString()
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
      return {
        nextFile: {
          schemaVersion: FILE_SCHEMA_VERSION,
          activeKeyVersion: activeKey.keyVersion,
          updatedAt: nowIso,
          entries: {
            ...existing?.entries,
            [entryKey]: encrypted,
          },
        },
        result: {
          configured: true,
          keyPreview: maskCredentialPreview(input.apiKey),
          workspace: trimmedWorkspace !== undefined && trimmedWorkspace.length > 0 ? trimmedWorkspace : null,
          updatedAt: nowIso,
        },
      }
    })
  }

  deleteVoiceCredential(actorId: string): boolean {
    const activeKey = this.#requireActiveKey('voice credential deletion')
    const entryKey = this.#voiceEntryKey(actorId)
    return this.#mutateFileLocked((existing) => {
      if (existing === undefined || !Object.prototype.hasOwnProperty.call(existing.entries, entryKey)) {
        return { result: false }
      }
      const nextEntries: Record<string, EncryptedCredentialEntry> = {}
      for (const [k, v] of Object.entries(existing.entries)) {
        if (k !== entryKey) nextEntries[k] = v
      }
      return {
        nextFile: {
          schemaVersion: FILE_SCHEMA_VERSION,
          activeKeyVersion: activeKey.keyVersion,
          updatedAt: this.#now().toISOString(),
          entries: nextEntries,
        },
        result: true,
      }
    })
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
    return this.#mutateFileLocked((existing) => {
      if (existing === undefined) {
        return {
          result: {
            filePath: this.filePath,
            activeKeyVersion: activeKey.keyVersion,
            totalEntries: 0,
            reencryptedCount: 0,
            alreadyCurrentCount: 0,
          },
        }
      }

      const nowIso = this.#now().toISOString()
      const nextEntries: Record<string, EncryptedCredentialEntry> = {}
      let reencryptedCount = 0
      let alreadyCurrentCount = 0

      // 写入前先在互斥锁内全量解密校验，避免密钥不匹配破坏原文件或覆盖并发写入。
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

      return {
        nextFile: {
          schemaVersion: FILE_SCHEMA_VERSION,
          activeKeyVersion: activeKey.keyVersion,
          updatedAt: nowIso,
          entries: nextEntries,
        },
        result: {
          filePath: this.filePath,
          activeKeyVersion: activeKey.keyVersion,
          totalEntries: Object.keys(nextEntries).length,
          reencryptedCount,
          alreadyCurrentCount,
        },
      }
    })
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
