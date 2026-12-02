export interface VoiceRateLimitConfig {
  /** Max concurrent `/api/voice/stt` WebSocket sessions per authenticated actor. */
  sttMaxConcurrentPerUser: number
  /** Max concurrent `/api/voice/stt` WebSocket sessions globally across all actors. */
  sttMaxConcurrentGlobal: number
  /** Idle timeout in milliseconds before a silent STT WebSocket is closed. */
  sttIdleTimeoutMs: number
  /** Sustained JSON control frames allowed per minute per actor on STT connections. */
  sttMaxControlPerMin: number
  /** Burst capacity of JSON control frames allowed per actor on STT connections. */
  sttControlBurst: number
  /** Sustained binary PCM audio bandwidth in bytes/sec on a single STT connection. */
  sttMaxAudioBytesPerSec: number
  /** Burst capacity of binary PCM audio in bytes on a single STT connection. */
  sttAudioBurstBytes: number
  /** Sustained binary audio frames/sec on a single STT connection. */
  sttMaxAudioFramesPerSec: number
  /** Burst capacity of binary audio frames on a single STT connection. */
  sttAudioBurstFrames: number
  /** Max concurrent `POST /api/voice/tts` requests per authenticated actor. */
  ttsMaxConcurrentPerUser: number
  /** Max concurrent `POST /api/voice/tts` requests globally across all actors. */
  ttsMaxConcurrentGlobal: number
  /** Max `POST /api/voice/tts` requests per minute per authenticated actor. */
  ttsMaxRequestsPerMinPerUser: number
  /** Max `POST /api/voice/tts` requests per minute globally across all actors. */
  ttsMaxRequestsPerMinGlobal: number
}

export const DEFAULT_VOICE_RATE_LIMIT_CONFIG: Readonly<VoiceRateLimitConfig> = Object.freeze({
  sttMaxConcurrentPerUser: 2,
  sttMaxConcurrentGlobal: 16,
  sttIdleTimeoutMs: 90_000,
  sttMaxControlPerMin: 30,
  sttControlBurst: 10,
  sttMaxAudioBytesPerSec: 96_000,
  sttAudioBurstBytes: 256_000,
  sttMaxAudioFramesPerSec: 80,
  sttAudioBurstFrames: 120,
  ttsMaxConcurrentPerUser: 2,
  ttsMaxConcurrentGlobal: 16,
  ttsMaxRequestsPerMinPerUser: 30,
  ttsMaxRequestsPerMinGlobal: 120,
})

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

export function resolveVoiceRateLimitConfig(
  overrides?: Partial<VoiceRateLimitConfig> | undefined,
): VoiceRateLimitConfig {
  return {
    sttMaxConcurrentPerUser: normalizePositiveInt(
      overrides?.sttMaxConcurrentPerUser,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxConcurrentPerUser,
    ),
    sttMaxConcurrentGlobal: normalizePositiveInt(
      overrides?.sttMaxConcurrentGlobal,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxConcurrentGlobal,
    ),
    sttIdleTimeoutMs: normalizePositiveInt(
      overrides?.sttIdleTimeoutMs,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttIdleTimeoutMs,
    ),
    sttMaxControlPerMin: normalizePositiveInt(
      overrides?.sttMaxControlPerMin,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxControlPerMin,
    ),
    sttControlBurst: normalizePositiveInt(
      overrides?.sttControlBurst,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttControlBurst,
    ),
    sttMaxAudioBytesPerSec: normalizePositiveInt(
      overrides?.sttMaxAudioBytesPerSec,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxAudioBytesPerSec,
    ),
    sttAudioBurstBytes: normalizePositiveInt(
      overrides?.sttAudioBurstBytes,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttAudioBurstBytes,
    ),
    sttMaxAudioFramesPerSec: normalizePositiveInt(
      overrides?.sttMaxAudioFramesPerSec,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxAudioFramesPerSec,
    ),
    sttAudioBurstFrames: normalizePositiveInt(
      overrides?.sttAudioBurstFrames,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttAudioBurstFrames,
    ),
    ttsMaxConcurrentPerUser: normalizePositiveInt(
      overrides?.ttsMaxConcurrentPerUser,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxConcurrentPerUser,
    ),
    ttsMaxConcurrentGlobal: normalizePositiveInt(
      overrides?.ttsMaxConcurrentGlobal,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxConcurrentGlobal,
    ),
    ttsMaxRequestsPerMinPerUser: normalizePositiveInt(
      overrides?.ttsMaxRequestsPerMinPerUser,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxRequestsPerMinPerUser,
    ),
    ttsMaxRequestsPerMinGlobal: normalizePositiveInt(
      overrides?.ttsMaxRequestsPerMinGlobal,
      DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxRequestsPerMinGlobal,
    ),
  }
}

export type VoiceRateLimitDenied = {
  readonly allowed: false
  readonly reason: 'rate-limit' | 'concurrency-limit'
  readonly scope: 'user' | 'global' | 'connection'
  readonly retryAfterSec: number
  readonly message: string
}

export type VoiceRateLimitResult =
  | { readonly allowed: true }
  | VoiceRateLimitDenied

export interface VoiceConcurrencyLease {
  readonly release: () => void
}

export interface SttConnectionLease extends VoiceConcurrencyLease {
  readonly consumeControl: () => VoiceRateLimitResult
  readonly consumeAudio: (byteLength: number) => VoiceRateLimitResult
}

export type AcquireSttConnectionResult =
  | { readonly allowed: true; readonly lease: SttConnectionLease }
  | VoiceRateLimitDenied

export type AcquireTtsRequestResult =
  | { readonly allowed: true; readonly lease: VoiceConcurrencyLease }
  | VoiceRateLimitDenied

export interface VoiceRateLimiterOptions {
  config?: Partial<VoiceRateLimitConfig> | undefined
  now?: (() => number) | undefined
}

const BUCKET_PRUNE_THRESHOLD = 128
const TOKEN_EPSILON = 1e-9

class TokenBucket {
  readonly #capacity: number
  readonly #refillPerMs: number
  #tokens: number
  #lastRefillMs: number

  constructor(capacity: number, refillPerMs: number, nowMs: number) {
    this.#capacity = capacity
    this.#refillPerMs = refillPerMs
    this.#tokens = capacity
    this.#lastRefillMs = nowMs
  }

  #refill(nowMs: number): void {
    if (nowMs <= this.#lastRefillMs) return
    const elapsedMs = nowMs - this.#lastRefillMs
    this.#tokens = Math.min(this.#capacity, this.#tokens + elapsedMs * this.#refillPerMs)
    this.#lastRefillMs = nowMs
  }

  isFull(nowMs: number): boolean {
    this.#refill(nowMs)
    return this.#tokens + TOKEN_EPSILON >= this.#capacity
  }

  check(cost: number, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    this.#refill(nowMs)
    if (cost <= 0) return { allowed: true }
    if (cost <= this.#tokens + TOKEN_EPSILON) return { allowed: true }
    const deficit = cost - this.#tokens
    const waitMs = this.#refillPerMs > 0 ? deficit / this.#refillPerMs : 1_000
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil(waitMs / 1_000)),
    }
  }

  deduct(cost: number): void {
    if (cost <= 0) return
    this.#tokens = Math.max(0, this.#tokens - cost)
  }

  consume(cost: number, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const decision = this.check(cost, nowMs)
    if (!decision.allowed) return decision
    this.deduct(cost)
    return decision
  }
}

class ConcurrencyTracker {
  #globalCount = 0
  readonly #perUserCounts = new Map<string, number>()

  get globalCount(): number {
    return this.#globalCount
  }

  userCount(actorId: string): number {
    return this.#perUserCounts.get(actorId) ?? 0
  }

  check(
    actorId: string,
    maxPerUser: number,
    maxGlobal: number,
    userMessage: string,
    globalMessage: string,
  ): VoiceRateLimitResult {
    const currentUser = this.#perUserCounts.get(actorId) ?? 0
    if (currentUser >= maxPerUser) {
      return {
        allowed: false,
        reason: 'concurrency-limit',
        scope: 'user',
        retryAfterSec: 1,
        message: userMessage,
      }
    }
    if (this.#globalCount >= maxGlobal) {
      return {
        allowed: false,
        reason: 'concurrency-limit',
        scope: 'global',
        retryAfterSec: 1,
        message: globalMessage,
      }
    }
    return { allowed: true }
  }

  commit(actorId: string): () => void {
    const currentUser = this.#perUserCounts.get(actorId) ?? 0
    this.#globalCount += 1
    this.#perUserCounts.set(actorId, currentUser + 1)

    let released = false
    return () => {
      if (released) return
      released = true
      this.#globalCount = Math.max(0, this.#globalCount - 1)
      const active = this.#perUserCounts.get(actorId) ?? 0
      if (active <= 1) {
        this.#perUserCounts.delete(actorId)
      } else {
        this.#perUserCounts.set(actorId, active - 1)
      }
    }
  }
}

function pruneFullBuckets(buckets: Map<string, TokenBucket>, nowMs: number): void {
  if (buckets.size < BUCKET_PRUNE_THRESHOLD) return
  for (const [key, bucket] of buckets) {
    if (bucket.isFull(nowMs)) {
      buckets.delete(key)
    }
  }
}

export class VoiceRateLimiter {
  readonly config: Readonly<VoiceRateLimitConfig>
  readonly #now: () => number
  readonly #sttConcurrency = new ConcurrencyTracker()
  readonly #ttsConcurrency = new ConcurrencyTracker()
  readonly #sttControlBuckets = new Map<string, TokenBucket>()
  readonly #ttsUserBuckets = new Map<string, TokenBucket>()
  readonly #ttsGlobalBucket: TokenBucket

  constructor(options: VoiceRateLimiterOptions = {}) {
    this.config = Object.freeze(resolveVoiceRateLimitConfig(options.config))
    this.#now = options.now ?? (() => Date.now())
    this.#ttsGlobalBucket = new TokenBucket(
      this.config.ttsMaxRequestsPerMinGlobal,
      this.config.ttsMaxRequestsPerMinGlobal / 60_000,
      this.#now(),
    )
  }

  get activeSttGlobal(): number {
    return this.#sttConcurrency.globalCount
  }

  get activeTtsGlobal(): number {
    return this.#ttsConcurrency.globalCount
  }

  activeSttForUser(actorId: string): number {
    return this.#sttConcurrency.userCount(actorId)
  }

  activeTtsForUser(actorId: string): number {
    return this.#ttsConcurrency.userCount(actorId)
  }

  #getSttControlBucket(actorId: string, nowMs: number): TokenBucket {
    let bucket = this.#sttControlBuckets.get(actorId)
    if (bucket === undefined) {
      pruneFullBuckets(this.#sttControlBuckets, nowMs)
      bucket = new TokenBucket(
        this.config.sttControlBurst,
        this.config.sttMaxControlPerMin / 60_000,
        nowMs,
      )
      this.#sttControlBuckets.set(actorId, bucket)
    }
    return bucket
  }

  #getTtsUserBucket(actorId: string, nowMs: number): TokenBucket {
    let bucket = this.#ttsUserBuckets.get(actorId)
    if (bucket === undefined) {
      pruneFullBuckets(this.#ttsUserBuckets, nowMs)
      bucket = new TokenBucket(
        this.config.ttsMaxRequestsPerMinPerUser,
        this.config.ttsMaxRequestsPerMinPerUser / 60_000,
        nowMs,
      )
      this.#ttsUserBuckets.set(actorId, bucket)
    }
    return bucket
  }

  acquireSttConnection(actorId: string): AcquireSttConnectionResult {
    const check = this.#sttConcurrency.check(
      actorId,
      this.config.sttMaxConcurrentPerUser,
      this.config.sttMaxConcurrentGlobal,
      'Too many concurrent voice recognition sessions for this user.',
      'Voice recognition capacity is currently full. Please retry shortly.',
    )
    if (!check.allowed) return check

    const release = this.#sttConcurrency.commit(actorId)
    const createdAtMs = this.#now()
    const audioBytesBucket = new TokenBucket(
      this.config.sttAudioBurstBytes,
      this.config.sttMaxAudioBytesPerSec / 1_000,
      createdAtMs,
    )
    const audioFramesBucket = new TokenBucket(
      this.config.sttAudioBurstFrames,
      this.config.sttMaxAudioFramesPerSec / 1_000,
      createdAtMs,
    )

    const lease: SttConnectionLease = {
      release,
      consumeControl: () => {
        const nowMs = this.#now()
        const bucket = this.#getSttControlBucket(actorId, nowMs)
        const decision = bucket.consume(1, nowMs)
        if (!decision.allowed) {
          return {
            allowed: false,
            reason: 'rate-limit',
            scope: 'user',
            retryAfterSec: decision.retryAfterSec,
            message: 'Too many voice recognition control commands. Please slow down and reconnect.',
          }
        }
        return { allowed: true }
      },
      consumeAudio: (byteLength: number) => {
        const nowMs = this.#now()
        const normalizedBytes = Math.max(0, byteLength)
        const bytesDecision = audioBytesBucket.check(normalizedBytes, nowMs)
        if (!bytesDecision.allowed) {
          return {
            allowed: false,
            reason: 'rate-limit',
            scope: 'connection',
            retryAfterSec: bytesDecision.retryAfterSec,
            message: 'Voice audio stream bandwidth exceeded the allowed limit.',
          }
        }
        const framesDecision = audioFramesBucket.check(1, nowMs)
        if (!framesDecision.allowed) {
          return {
            allowed: false,
            reason: 'rate-limit',
            scope: 'connection',
            retryAfterSec: framesDecision.retryAfterSec,
            message: 'Voice audio frame rate exceeded the allowed limit.',
          }
        }
        audioBytesBucket.deduct(normalizedBytes)
        audioFramesBucket.deduct(1)
        return { allowed: true }
      },
    }

    return { allowed: true, lease }
  }

  acquireTtsRequest(actorId: string): AcquireTtsRequestResult {
    const concurrencyCheck = this.#ttsConcurrency.check(
      actorId,
      this.config.ttsMaxConcurrentPerUser,
      this.config.ttsMaxConcurrentGlobal,
      'Too many concurrent speech synthesis requests for this user.',
      'Speech synthesis capacity is currently full. Please retry shortly.',
    )
    if (!concurrencyCheck.allowed) return concurrencyCheck

    const nowMs = this.#now()
    const userBucket = this.#getTtsUserBucket(actorId, nowMs)
    const userRateDecision = userBucket.check(1, nowMs)
    if (!userRateDecision.allowed) {
      return {
        allowed: false,
        reason: 'rate-limit',
        scope: 'user',
        retryAfterSec: userRateDecision.retryAfterSec,
        message: 'Speech synthesis rate limit exceeded for this user. Please retry shortly.',
      }
    }

    const globalRateDecision = this.#ttsGlobalBucket.check(1, nowMs)
    if (!globalRateDecision.allowed) {
      return {
        allowed: false,
        reason: 'rate-limit',
        scope: 'global',
        retryAfterSec: globalRateDecision.retryAfterSec,
        message: 'Global speech synthesis rate limit exceeded. Please retry shortly.',
      }
    }

    userBucket.deduct(1)
    this.#ttsGlobalBucket.deduct(1)
    const release = this.#ttsConcurrency.commit(actorId)
    return { allowed: true, lease: { release } }
  }
}
