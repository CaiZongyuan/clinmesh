import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import {
  launchDisplayModeSchema,
  launchTicketPayloadSchema,
  type LaunchDisplayMode,
  type LaunchSignatureMode,
  type LaunchTicketPayload,
} from '@clinmesh/contracts/launch'
import {
  SignJWT,
  createLocalJWKSet,
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors as joseErrors,
  importJWK,
  importSPKI,
  jwtVerify,
  type CryptoKey,
  type JSONWebKeySet,
  type JWK,
  type JWSHeaderParameters,
  type JWTVerifyGetKey,
  type KeyObject,
} from 'jose'
import { z } from 'zod'
import { IdentityError } from '../domain/accounts.ts'
import {
  DEFAULT_LAUNCH_CLOCK_TOLERANCE_SECONDS,
  DEFAULT_ROLE_SELECTION_TOKEN_TTL_SECONDS,
  LAUNCH_ROLE_SELECTION_ISSUER,
  MAX_LAUNCH_CLOCK_TOLERANCE_SECONDS,
  MAX_LAUNCH_TICKET_LIFETIME_SECONDS,
  normalizeFrameAncestorOrigins,
  validateLaunchTicketTiming,
} from '../domain/launch-context.ts'

export type LaunchAsymmetricAlgorithm = 'RS256' | 'ES256'
export type LaunchAllowedAlgorithm = LaunchAsymmetricAlgorithm | 'HS256'

export interface LaunchPublicKeyEntry {
  readonly kid?: string | undefined
  readonly alg?: LaunchAsymmetricAlgorithm | undefined
  /** PEM-encoded SPKI public key, JWK object, or WebCrypto/Node CryptoKey. */
  readonly key: string | JWK | CryptoKey | KeyObject
}

export interface LaunchHmacSecretEntry {
  readonly kid?: string | undefined
  readonly secret: string
}

export interface LaunchConfig {
  readonly allowedIssuers: readonly string[]
  readonly audience: string
  /** 时钟偏差容差（秒），严格限制在 `[0, 5]`，默认 `5`。 */
  readonly clockToleranceSeconds?: number | undefined
  /** 票据有效期上限 `exp - iat`（秒），严格限制在 `(0, 60]`，默认 `60`。 */
  readonly maxTicketLifetimeSeconds?: number | undefined
  /** 非对称公钥来源（仅来自环境变量或部署方密钥文件）。 */
  readonly jwks?: JSONWebKeySet | undefined
  readonly jwksFilePath?: string | undefined
  readonly jwksUrl?: string | undefined
  readonly jwksFetcher?: typeof fetch | undefined
  /** 远程 JWKS 拉取超时（毫秒，默认 5000）。 */
  readonly jwksTimeoutMs?: number | undefined
  /** 远程 JWKS 未知 kid 刷新冷却时间（毫秒，默认 30000）。 */
  readonly jwksCooldownMs?: number | undefined
  readonly publicKeys?: readonly LaunchPublicKeyEntry[] | undefined
  /** 显式开启 HMAC-SHA256 降级（默认关闭）。 */
  readonly allowHmacDegraded?: boolean | undefined
  readonly hmacSecret?: string | undefined
  readonly hmacSecretFilePath?: string | undefined
  readonly hmacSecrets?: readonly LaunchHmacSecretEntry[] | undefined
  /** 跨站内嵌允许的父页面源白名单（必须为 `https://` 源，禁止通配符）。 */
  readonly frameAncestors?: readonly string[] | undefined
  /** 是否信任反向代理写入的 `X-Forwarded-Proto` / `Forwarded` 最右跳协议头（默认 `false`）。 */
  readonly trustProxy?: boolean | undefined
  /** 票据未指定 `workspaceId` 时的默认目标工作区。 */
  readonly defaultWorkspaceId?: string | undefined
  /** 启动日志记录器（用于如实报告 `'asymmetric'` / `'hmac-degraded'` 状态，严禁输出密钥）。 */
  readonly logger?: Pick<Console, 'info' | 'warn'> | undefined
}

export interface VerifiedLaunchTicket {
  readonly alg: LaunchAllowedAlgorithm
  readonly kid?: string | undefined
  readonly payload: LaunchTicketPayload
}

const roleSelectionTokenPayloadSchema = z.object({
  iss: z.literal(LAUNCH_ROLE_SELECTION_ISSUER),
  aud: z.literal(LAUNCH_ROLE_SELECTION_ISSUER),
  sub: z.string().min(1),
  jti: z.string().min(1),
  iat: z.number().finite(),
  exp: z.number().finite(),
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  sourceSystem: z.string().min(1),
  displayMode: launchDisplayModeSchema,
  ancestorOrigin: z.string().min(1).optional(),
  allowedPractitionerRoleIds: z.array(z.string().min(1)).min(2),
  originTicketIssuer: z.string().min(1),
  originTicketJti: z.string().min(1),
  patientId: z.string().min(1).optional(),
  encounterId: z.string().min(1).optional(),
  departmentId: z.string().min(1).optional(),
  wardId: z.string().min(1).optional(),
  intent: z.string().min(1).optional(),
})

export type VerifiedRoleSelectionToken = z.infer<typeof roleSelectionTokenPayloadSchema>

const jwksSchema = z.object({
  keys: z.array(z.record(z.string(), z.unknown())),
})

const hmacSecretFileMapSchema = z.union([
  z.object({
    keys: z.array(z.object({
      kid: z.string().trim().min(1).optional(),
      secret: z.string().min(1),
    })).min(1),
  }),
  z.record(z.string().trim().min(1), z.string().min(1)),
])

const MIN_HMAC_SECRET_BYTES = 32
const DEFAULT_JWKS_TIMEOUT_MS = 5_000
const DEFAULT_JWKS_COOLDOWN_MS = 30_000

function isCryptoOrKeyObject(value: unknown): value is CryptoKey | KeyObject {
  return typeof value === 'object' && value !== null && ('type' in value || 'asymmetricKeyType' in value)
}

function filterAsymmetricJwks(raw: unknown, sourceLabel: string): JSONWebKeySet {
  const parsed = jwksSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`Invalid JWKS payload from ${sourceLabel}: expected { "keys": [...] }`)
  }
  const keys = parsed.data.keys.filter(key => key.kty !== 'oct') as JWK[]
  return { keys }
}

function fileFingerprint(filePath: string): string {
  const stats = statSync(filePath)
  return `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
}

function readJwksFile(filePath: string): { readonly fingerprint: string; readonly jwks: JSONWebKeySet } {
  const fingerprint = fileFingerprint(filePath)
  const content = readFileSync(filePath, 'utf8')
  const parsed: unknown = JSON.parse(content)
  return {
    fingerprint,
    jwks: filterAsymmetricJwks(parsed, filePath),
  }
}

function normalizeHmacSecret(secret: string, sourceLabel: string): Uint8Array {
  const trimmed = secret.trim()
  const bytes = new TextEncoder().encode(trimmed)
  if (bytes.byteLength < MIN_HMAC_SECRET_BYTES) {
    throw new Error(`Launch HMAC secret from ${sourceLabel} must be at least ${MIN_HMAC_SECRET_BYTES} bytes`)
  }
  return bytes
}

interface ParsedHmacSecretEntry {
  readonly kid?: string | undefined
  readonly bytes: Uint8Array
}

function readHmacSecretFile(filePath: string): ParsedHmacSecretEntry[] {
  const raw = readFileSync(filePath, 'utf8').trim()
  if (raw.startsWith('{')) {
    const parsedJson: unknown = JSON.parse(raw)
    const parsed = hmacSecretFileMapSchema.parse(parsedJson)
    if ('keys' in parsed && Array.isArray(parsed.keys)) {
      return parsed.keys.map(entry => ({
        ...(entry.kid === undefined ? {} : { kid: entry.kid }),
        bytes: normalizeHmacSecret(entry.secret, filePath),
      }))
    }
    return Object.entries(parsed).map(([kid, secret]) => ({
      kid,
      bytes: normalizeHmacSecret(secret, `${filePath}#${kid}`),
    }))
  }
  return [{ bytes: normalizeHmacSecret(raw, filePath) }]
}

function mapJoseVerifyError(error: unknown): IdentityError {
  if (error instanceof IdentityError) return error
  if (error instanceof joseErrors.JOSEAlgNotAllowed) {
    return new IdentityError('LAUNCH_SIGNATURE_ALGORITHM_NOT_ALLOWED', 'Launch ticket signing algorithm is not allowed')
  }
  if (error instanceof joseErrors.JWTExpired) {
    return new IdentityError('LAUNCH_TICKET_EXPIRED', 'Launch ticket has expired')
  }
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    if (error.claim === 'iss') {
      return new IdentityError('LAUNCH_TICKET_ISSUER_MISMATCH', 'Launch ticket issuer is not trusted')
    }
    if (error.claim === 'aud') {
      return new IdentityError('LAUNCH_TICKET_AUDIENCE_MISMATCH', 'Launch ticket audience does not match')
    }
    if (error.claim === 'nbf' || error.claim === 'iat') {
      return new IdentityError('LAUNCH_TICKET_CLOCK_SKEW', 'Launch ticket timestamp exceeds clock skew tolerance')
    }
  }
  return new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket signature or claims could not be verified')
}

export class LaunchTicketVerifier {
  readonly mode: LaunchSignatureMode
  readonly allowedFrameAncestors: readonly string[]
  readonly allowedIssuers: readonly string[]
  readonly audience: string
  readonly clockToleranceSeconds: number
  readonly maxTicketLifetimeSeconds: number
  readonly defaultWorkspaceId: string | undefined
  readonly trustProxy: boolean

  readonly #allowedAlgorithms: ReadonlySet<LaunchAllowedAlgorithm>
  readonly #authSelectionKey: Uint8Array
  readonly #config: LaunchConfig | undefined
  readonly #jwksCooldownMs: number
  readonly #jwksTimeoutMs: number
  readonly #logger: Pick<Console, 'info' | 'warn'> | undefined
  readonly #staticPublicKeys: readonly LaunchPublicKeyEntry[]
  readonly #importedPublicKeyCache = new Map<string, CryptoKey | KeyObject>()
  readonly #staticLocalJwks: JWTVerifyGetKey | undefined
  readonly #remoteJwks: JWTVerifyGetKey | undefined
  #fileJwks: JWTVerifyGetKey | undefined
  #fileJwksFingerprint: string | undefined
  #fetchedUrlJwks: JWTVerifyGetKey | undefined
  #lastJwksMissRefreshAtMs: number | undefined
  #hmacEntries: ParsedHmacSecretEntry[] = []
  #hmacFileFingerprint: string | undefined
  #announced = false

  constructor(options: {
    readonly authSecret: string
    readonly launch?: LaunchConfig | undefined
  }) {
    this.#authSelectionKey = createHmac('sha256', options.authSecret)
      .update('clinmesh:launch-role-selection:v1')
      .digest()
    this.#config = options.launch
    this.#logger = options.launch?.logger
    this.defaultWorkspaceId = options.launch?.defaultWorkspaceId
    this.trustProxy = options.launch?.trustProxy === true
    this.#jwksTimeoutMs = options.launch?.jwksTimeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS
    this.#jwksCooldownMs = options.launch?.jwksCooldownMs ?? DEFAULT_JWKS_COOLDOWN_MS
    if (!Number.isFinite(this.#jwksTimeoutMs) || this.#jwksTimeoutMs <= 0) {
      throw new Error('Launch jwksTimeoutMs must be a positive finite number')
    }
    if (!Number.isFinite(this.#jwksCooldownMs) || this.#jwksCooldownMs < 0) {
      throw new Error('Launch jwksCooldownMs must be a non-negative finite number')
    }

    if (options.launch === undefined) {
      this.mode = 'disabled'
      this.allowedFrameAncestors = []
      this.allowedIssuers = []
      this.audience = ''
      this.clockToleranceSeconds = DEFAULT_LAUNCH_CLOCK_TOLERANCE_SECONDS
      this.maxTicketLifetimeSeconds = MAX_LAUNCH_TICKET_LIFETIME_SECONDS
      this.#allowedAlgorithms = new Set()
      this.#staticPublicKeys = []
      return
    }

    const launch = options.launch
    this.allowedFrameAncestors = normalizeFrameAncestorOrigins(launch.frameAncestors)
    this.clockToleranceSeconds = launch.clockToleranceSeconds ?? DEFAULT_LAUNCH_CLOCK_TOLERANCE_SECONDS
    this.maxTicketLifetimeSeconds = launch.maxTicketLifetimeSeconds ?? MAX_LAUNCH_TICKET_LIFETIME_SECONDS
    if (
      !Number.isFinite(this.clockToleranceSeconds)
      || this.clockToleranceSeconds < 0
      || this.clockToleranceSeconds > MAX_LAUNCH_CLOCK_TOLERANCE_SECONDS
    ) {
      throw new Error(`Launch clockToleranceSeconds must be within [0, ${MAX_LAUNCH_CLOCK_TOLERANCE_SECONDS}]`)
    }
    if (
      !Number.isFinite(this.maxTicketLifetimeSeconds)
      || this.maxTicketLifetimeSeconds <= 0
      || this.maxTicketLifetimeSeconds > MAX_LAUNCH_TICKET_LIFETIME_SECONDS
    ) {
      throw new Error(`Launch maxTicketLifetimeSeconds must be within (0, ${MAX_LAUNCH_TICKET_LIFETIME_SECONDS}]`)
    }

    this.#staticPublicKeys = launch.publicKeys ?? []
    for (const entry of this.#staticPublicKeys) {
      if (typeof entry.key === 'object' && !isCryptoOrKeyObject(entry.key) && entry.key.kty === 'oct') {
        throw new Error('Symmetric JWK (kty="oct") is forbidden in asymmetric publicKeys configuration')
      }
    }

    let usableAsymmetricKeyCount = this.#staticPublicKeys.length
    if (launch.jwks !== undefined) {
      const filtered = filterAsymmetricJwks(launch.jwks, 'launch.jwks')
      if (filtered.keys.length > 0) {
        this.#staticLocalJwks = createLocalJWKSet(filtered)
        usableAsymmetricKeyCount += filtered.keys.length
      }
    }
    if (launch.jwksFilePath !== undefined) {
      const loaded = readJwksFile(launch.jwksFilePath)
      this.#fileJwksFingerprint = loaded.fingerprint
      if (loaded.jwks.keys.length > 0) {
        this.#fileJwks = createLocalJWKSet(loaded.jwks)
        usableAsymmetricKeyCount += loaded.jwks.keys.length
      }
    }
    if (launch.jwksUrl !== undefined) {
      const parsedUrl = new URL(launch.jwksUrl)
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`Launch jwksUrl must use http:// or https://: ${launch.jwksUrl}`)
      }
      if (launch.jwksFetcher === undefined) {
        this.#remoteJwks = createRemoteJWKSet(parsedUrl, {
          cooldownDuration: this.#jwksCooldownMs,
          timeoutDuration: this.#jwksTimeoutMs,
        })
      }
    }

    const hasAsymmetric = usableAsymmetricKeyCount > 0 || launch.jwksUrl !== undefined

    const hmacEnabled = launch.allowHmacDegraded === true
    if (hmacEnabled) {
      this.#hmacEntries = this.#loadHmacSecrets(launch)
      if (this.#hmacEntries.length === 0) {
        throw new Error('CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED=true requires an HMAC secret via environment variable or secret file')
      }
    }

    if (!hasAsymmetric && !hmacEnabled) {
      this.mode = 'disabled'
      this.allowedIssuers = []
      this.audience = ''
      this.#allowedAlgorithms = new Set()
      return
    }

    const issuers = [...new Set(launch.allowedIssuers.map(item => item.trim()).filter(Boolean))]
    if (issuers.length === 0) {
      throw new Error('Launch configuration requires at least one trusted issuer in allowedIssuers')
    }
    const audience = launch.audience.trim()
    if (audience.length === 0) {
      throw new Error('Launch configuration requires a non-empty audience')
    }
    this.allowedIssuers = issuers
    this.audience = audience

    const algorithms = new Set<LaunchAllowedAlgorithm>()
    if (hasAsymmetric) {
      algorithms.add('RS256')
      algorithms.add('ES256')
    }
    if (hmacEnabled) {
      algorithms.add('HS256')
    }
    this.#allowedAlgorithms = algorithms
    this.mode = hmacEnabled ? 'hmac-degraded' : 'asymmetric'
  }

  announceStartupStatus(): void {
    if (this.#announced) return
    this.#announced = true
    if (this.mode === 'disabled') return
    const logger = this.#logger ?? console
    if (this.mode === 'hmac-degraded') {
      logger.warn(
        '[clinmesh:identity] launchSignature=hmac-degraded: 诊间拉起已显式开启 HMAC-SHA256 降级验签模式，请尽快迁移至 RS256/ES256 非对称签名',
      )
      return
    }
    logger.info(
      '[clinmesh:identity] launchSignature=asymmetric: 诊间拉起已启用非对称验签（RS256/ES256）',
    )
  }

  async verifyLaunchTicket(ticket: string, nowMs: number): Promise<VerifiedLaunchTicket> {
    if (this.mode === 'disabled') {
      throw new IdentityError('LAUNCH_DISABLED', 'Clinical room launch context exchange is not enabled')
    }

    let protectedHeader: JWSHeaderParameters
    try {
      protectedHeader = decodeProtectedHeader(ticket)
    } catch {
      throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket is not a valid compact JWS')
    }

    const alg = protectedHeader.alg
    if (typeof alg !== 'string' || !this.#allowedAlgorithms.has(alg as LaunchAllowedAlgorithm)) {
      throw new IdentityError(
        'LAUNCH_SIGNATURE_ALGORITHM_NOT_ALLOWED',
        'Launch ticket signing algorithm is not allowed',
      )
    }
    const verifiedAlg = alg as LaunchAllowedAlgorithm

    const getKey: JWTVerifyGetKey = async (header, token) => {
      if (verifiedAlg === 'HS256') {
        return this.#resolveHmacKey(header.kid)
      }
      return this.#resolveAsymmetricKey(header, token, verifiedAlg, nowMs)
    }

    let rawPayload: unknown
    try {
      const verified = await jwtVerify(ticket, getKey, {
        algorithms: [verifiedAlg],
        audience: this.audience,
        clockTolerance: this.clockToleranceSeconds,
        currentDate: new Date(nowMs),
        issuer: [...this.allowedIssuers],
        requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'jti'],
      })
      rawPayload = verified.payload
    } catch (error) {
      throw mapJoseVerifyError(error)
    }

    const parsed = launchTicketPayloadSchema.safeParse(rawPayload)
    if (!parsed.success) {
      throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket payload does not match required SMART launch schema')
    }

    validateLaunchTicketTiming({
      clockToleranceSeconds: this.clockToleranceSeconds,
      exp: parsed.data.exp,
      iat: parsed.data.iat,
      maxLifetimeSeconds: this.maxTicketLifetimeSeconds,
      ...(parsed.data.nbf === undefined ? {} : { nbf: parsed.data.nbf }),
      nowMs,
    })

    return {
      alg: verifiedAlg,
      ...(typeof protectedHeader.kid === 'string' && protectedHeader.kid.trim().length > 0
        ? { kid: protectedHeader.kid.trim() }
        : {}),
      payload: parsed.data,
    }
  }

  async issueRoleSelectionToken(input: {
    readonly actorId: string
    readonly userId: string
    readonly workspaceId: string
    readonly sourceSystem: string
    readonly displayMode: LaunchDisplayMode
    readonly ancestorOrigin?: string | undefined
    readonly allowedPractitionerRoleIds: readonly string[]
    readonly originTicketIssuer: string
    readonly originTicketJti: string
    readonly patientId?: string | undefined
    readonly encounterId?: string | undefined
    readonly departmentId?: string | undefined
    readonly wardId?: string | undefined
    readonly intent?: string | undefined
    readonly nowMs: number
    readonly ttlSeconds?: number | undefined
  }): Promise<{ readonly token: string; readonly expiresAtIso: string }> {
    const nowSeconds = Math.floor(input.nowMs / 1_000)
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_ROLE_SELECTION_TOKEN_TTL_SECONDS
    const expSeconds = nowSeconds + ttlSeconds
    const token = await new SignJWT({
      userId: input.userId,
      workspaceId: input.workspaceId,
      sourceSystem: input.sourceSystem,
      displayMode: input.displayMode,
      ...(input.ancestorOrigin === undefined ? {} : { ancestorOrigin: input.ancestorOrigin }),
      allowedPractitionerRoleIds: [...input.allowedPractitionerRoleIds],
      originTicketIssuer: input.originTicketIssuer,
      originTicketJti: input.originTicketJti,
      ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
      ...(input.encounterId === undefined ? {} : { encounterId: input.encounterId }),
      ...(input.departmentId === undefined ? {} : { departmentId: input.departmentId }),
      ...(input.wardId === undefined ? {} : { wardId: input.wardId }),
      ...(input.intent === undefined ? {} : { intent: input.intent }),
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(LAUNCH_ROLE_SELECTION_ISSUER)
      .setAudience(LAUNCH_ROLE_SELECTION_ISSUER)
      .setSubject(input.actorId)
      .setJti(randomUUID())
      .setIssuedAt(nowSeconds)
      .setExpirationTime(expSeconds)
      .sign(this.#authSelectionKey)

    return {
      token,
      expiresAtIso: new Date(expSeconds * 1_000).toISOString(),
    }
  }

  async verifyRoleSelectionToken(token: string, nowMs: number): Promise<VerifiedRoleSelectionToken> {
    if (this.mode === 'disabled') {
      throw new IdentityError('LAUNCH_DISABLED', 'Clinical room launch context exchange is not enabled')
    }
    try {
      const verified = await jwtVerify(token, this.#authSelectionKey, {
        algorithms: ['HS256'],
        audience: LAUNCH_ROLE_SELECTION_ISSUER,
        clockTolerance: this.clockToleranceSeconds,
        currentDate: new Date(nowMs),
        issuer: LAUNCH_ROLE_SELECTION_ISSUER,
        requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'jti'],
      })
      const parsed = roleSelectionTokenPayloadSchema.safeParse(verified.payload)
      if (!parsed.success) {
        throw new IdentityError('LAUNCH_TICKET_INVALID', 'Role selection token payload is invalid')
      }
      return parsed.data
    } catch (error) {
      throw mapJoseVerifyError(error)
    }
  }

  #loadHmacSecrets(launch: LaunchConfig): ParsedHmacSecretEntry[] {
    const entries: ParsedHmacSecretEntry[] = []
    if (launch.hmacSecret !== undefined) {
      entries.push({ bytes: normalizeHmacSecret(launch.hmacSecret, 'launch.hmacSecret') })
    }
    if (launch.hmacSecretFilePath !== undefined) {
      this.#hmacFileFingerprint = fileFingerprint(launch.hmacSecretFilePath)
      entries.push(...readHmacSecretFile(launch.hmacSecretFilePath))
    }
    if (launch.hmacSecrets !== undefined) {
      for (const item of launch.hmacSecrets) {
        entries.push({
          ...(item.kid === undefined ? {} : { kid: item.kid }),
          bytes: normalizeHmacSecret(item.secret, `launch.hmacSecrets${item.kid ? `#${item.kid}` : ''}`),
        })
      }
    }
    return entries
  }

  #resolveHmacKey(kid: string | undefined): Uint8Array {
    if (this.#config?.hmacSecretFilePath !== undefined) {
      const currentFingerprint = fileFingerprint(this.#config.hmacSecretFilePath)
      if (currentFingerprint !== this.#hmacFileFingerprint) {
        this.#hmacEntries = this.#loadHmacSecrets(this.#config)
      }
    }

    const findMatch = (entries: readonly ParsedHmacSecretEntry[]): Uint8Array | undefined => {
      if (kid !== undefined) {
        return entries.find(entry => entry.kid === kid)?.bytes
          ?? (entries.length === 1 && entries[0]!.kid === undefined ? entries[0]!.bytes : undefined)
      }
      return entries.find(entry => entry.kid === undefined)?.bytes
        ?? (entries.length === 1 ? entries[0]!.bytes : undefined)
    }

    const found = findMatch(this.#hmacEntries)
    if (found !== undefined) return found

    if (this.#config?.hmacSecretFilePath !== undefined) {
      this.#hmacEntries = this.#loadHmacSecrets(this.#config)
      const reloaded = findMatch(this.#hmacEntries)
      if (reloaded !== undefined) return reloaded
    }

    throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket verification key is unavailable')
  }

  async #resolveAsymmetricKey(
    header: Parameters<JWTVerifyGetKey>[0],
    token: Parameters<JWTVerifyGetKey>[1],
    alg: LaunchAsymmetricAlgorithm,
    nowMs: number,
  ): Promise<CryptoKey | KeyObject> {
    const kid = typeof header.kid === 'string' && header.kid.trim().length > 0
      ? header.kid.trim()
      : undefined

    // 1. Static inline publicKeys
    const staticKey = await this.#resolveFromStaticPublicKeys(kid, alg)
    if (staticKey !== undefined) return staticKey

    // 2. Inline JWKS
    if (this.#staticLocalJwks !== undefined) {
      try {
        return await this.#staticLocalJwks(header, token) as CryptoKey | KeyObject
      } catch (error) {
        if (!(error instanceof joseErrors.JWKSNoMatchingKey)) throw error
      }
    }

    // 3. Deployment JWKS file (supports live kid rotation & immediate key revocation via file fingerprint check)
    if (this.#fileJwks !== undefined && this.#config?.jwksFilePath !== undefined) {
      const currentFingerprint = fileFingerprint(this.#config.jwksFilePath)
      if (currentFingerprint !== this.#fileJwksFingerprint) {
        const reloaded = readJwksFile(this.#config.jwksFilePath)
        this.#fileJwks = createLocalJWKSet(reloaded.jwks)
        this.#fileJwksFingerprint = reloaded.fingerprint
      }
      try {
        return await this.#fileJwks(header, token) as CryptoKey | KeyObject
      } catch (error) {
        if (error instanceof joseErrors.JWKSNoMatchingKey) {
          const reloaded = readJwksFile(this.#config.jwksFilePath)
          this.#fileJwks = createLocalJWKSet(reloaded.jwks)
          this.#fileJwksFingerprint = reloaded.fingerprint
          try {
            return await this.#fileJwks(header, token) as CryptoKey | KeyObject
          } catch (retryError) {
            if (!(retryError instanceof joseErrors.JWKSNoMatchingKey)) throw retryError
          }
        } else {
          throw error
        }
      }
    }

    // 4. Remote JWKS URL (with optional custom fetcher for controlled tests)
    if (this.#config?.jwksUrl !== undefined) {
      if (this.#config.jwksFetcher !== undefined) {
        const hadCachedJwks = this.#fetchedUrlJwks !== undefined
        if (this.#fetchedUrlJwks !== undefined) {
          try {
            return await this.#fetchedUrlJwks(header, token) as CryptoKey | KeyObject
          } catch (error) {
            if (!(error instanceof joseErrors.JWKSNoMatchingKey)) throw error
          }
        }
        if (
          hadCachedJwks
          && this.#lastJwksMissRefreshAtMs !== undefined
          && nowMs - this.#lastJwksMissRefreshAtMs < this.#jwksCooldownMs
        ) {
          throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket verification key is unavailable')
        }
        if (hadCachedJwks) {
          this.#lastJwksMissRefreshAtMs = nowMs
        }
        const rawJwks = await this.#fetchCustomJwksWithTimeout(this.#config.jwksFetcher, this.#config.jwksUrl)
        this.#fetchedUrlJwks = createLocalJWKSet(filterAsymmetricJwks(rawJwks, this.#config.jwksUrl))
        try {
          return await this.#fetchedUrlJwks(header, token) as CryptoKey | KeyObject
        } catch (error) {
          if (error instanceof joseErrors.JWKSNoMatchingKey) {
            throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket verification key is unavailable')
          }
          throw error
        }
      }
      if (this.#remoteJwks !== undefined) {
        return await this.#remoteJwks(header, token) as CryptoKey | KeyObject
      }
    }

    throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket verification key is unavailable')
  }

  async #fetchCustomJwksWithTimeout(fetcher: typeof fetch, jwksUrl: string): Promise<unknown> {
    const controller = new AbortController()
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort()
        reject(new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket verification key is unavailable'))
      }, this.#jwksTimeoutMs)
    })
    try {
      const response = await Promise.race([
        fetcher(jwksUrl, {
          headers: { accept: 'application/json' },
          method: 'GET',
          signal: controller.signal,
        }),
        timeoutPromise,
      ])
      if (!response.ok) {
        throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket verification key is unavailable')
      }
      return await Promise.race([response.json(), timeoutPromise])
    } catch (error) {
      if (error instanceof IdentityError) throw error
      throw new IdentityError('LAUNCH_TICKET_INVALID', 'Launch ticket verification key is unavailable')
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    }
  }

  async #resolveFromStaticPublicKeys(
    kid: string | undefined,
    alg: LaunchAsymmetricAlgorithm,
  ): Promise<CryptoKey | KeyObject | undefined> {
    if (this.#staticPublicKeys.length === 0) return undefined

    let entry: LaunchPublicKeyEntry | undefined
    if (kid !== undefined) {
      entry = this.#staticPublicKeys.find(
        candidate => candidate.kid === kid && (candidate.alg === undefined || candidate.alg === alg),
      )
    } else {
      const algMatched = this.#staticPublicKeys.filter(
        candidate => candidate.alg === undefined || candidate.alg === alg,
      )
      entry = algMatched.find(candidate => candidate.kid === undefined)
        ?? (algMatched.length === 1 ? algMatched[0] : undefined)
    }

    if (entry === undefined) return undefined
    if (isCryptoOrKeyObject(entry.key)) return entry.key

    const cacheKey = `${this.#staticPublicKeys.indexOf(entry)}:${alg}`
    const cached = this.#importedPublicKeyCache.get(cacheKey)
    if (cached !== undefined) return cached

    const imported = typeof entry.key === 'string'
      ? await importSPKI(entry.key, alg)
      : await importJWK(entry.key, entry.key.alg ?? alg)

    if (imported instanceof Uint8Array) {
      throw new IdentityError('LAUNCH_SIGNATURE_ALGORITHM_NOT_ALLOWED', 'Launch ticket signing algorithm is not allowed')
    }
    this.#importedPublicKeyCache.set(cacheKey, imported)
    return imported
  }
}
