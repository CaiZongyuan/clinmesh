import { createHash } from 'node:crypto'

export interface PersistentCacheBackend {
  get(key: string, nowMs: number): string | undefined
  set(key: string, value: string, expiresAtMs: number): void
  prune(nowMs: number): number
  clear(): void
}

interface LruEntry<T> {
  readonly value: T
  readonly expiresAtMs: number
}

export interface TwoTierCacheOptions {
  readonly maxL1Entries?: number | undefined
  readonly persistent?: PersistentCacheBackend | undefined
  readonly now?: (() => number) | undefined
}

/**
 * ToolUniverse-inspired two-tier result cache:
 * - L1 in-memory LRU for hot-path millisecond hits
 * - Optional L2 persistent SQLite backend surviving server restarts
 * - Singleflight in-flight deduplication so concurrent identical external requests run once
 * - Never caches thrown failures or error responses (`shouldCache` predicate)
 */
export class TwoTierResultCache {
  readonly #maxL1Entries: number
  readonly #persistent: PersistentCacheBackend | undefined
  readonly #now: () => number
  readonly #l1 = new Map<string, LruEntry<unknown>>()
  readonly #inflight = new Map<string, Promise<unknown>>()
  #l1Hits = 0
  #l2Hits = 0
  #misses = 0

  constructor(options: TwoTierCacheOptions = {}) {
    this.#maxL1Entries = Math.max(16, options.maxL1Entries ?? 512)
    this.#persistent = options.persistent
    this.#now = options.now ?? (() => Date.now())
  }

  static buildKey(namespace: string, version: string, params: unknown): string {
    const hash = createHash('sha256')
      .update(JSON.stringify(params ?? null))
      .digest('hex')
      .slice(0, 32)
    return `${namespace}:${version}:${hash}`
  }

  getStats(): { readonly l1Hits: number; readonly l2Hits: number; readonly misses: number; readonly l1Size: number } {
    return {
      l1Hits: this.#l1Hits,
      l2Hits: this.#l2Hits,
      misses: this.#misses,
      l1Size: this.#l1.size,
    }
  }

  async getOrCompute<T>(
    key: string,
    ttlMs: number,
    compute: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true,
  ): Promise<{ readonly value: T; readonly cacheHit: 'l1' | 'l2' | 'miss' }> {
    const nowMs = this.#now()

    const l1Hit = this.#l1.get(key)
    if (l1Hit !== undefined) {
      if (l1Hit.expiresAtMs > nowMs) {
        // Refresh LRU recency
        this.#l1.delete(key)
        this.#l1.set(key, l1Hit)
        this.#l1Hits += 1
        return { value: l1Hit.value as T, cacheHit: 'l1' }
      }
      this.#l1.delete(key)
    }

    if (this.#persistent) {
      const raw = this.#persistent.get(key, nowMs)
      if (raw !== undefined) {
        try {
          const parsed = JSON.parse(raw) as T
          this.#setL1(key, parsed, nowMs + Math.min(ttlMs, 10 * 60_000))
          this.#l2Hits += 1
          return { value: parsed, cacheHit: 'l2' }
        } catch {
          // Ignore corrupted cache entry and recompute
        }
      }
    }

    const existingFlight = this.#inflight.get(key)
    if (existingFlight !== undefined) {
      const value = await existingFlight as T
      return { value, cacheHit: 'l1' }
    }

    this.#misses += 1
    const flight = compute()
      .then((value) => {
        if (ttlMs > 0 && shouldCache(value)) {
          const expiresAtMs = this.#now() + ttlMs
          this.#setL1(key, value, expiresAtMs)
          if (this.#persistent) {
            try {
              this.#persistent.set(key, JSON.stringify(value), expiresAtMs)
            } catch {
              // Best-effort persistent cache write
            }
          }
        }
        return value
      })
      .finally(() => {
        this.#inflight.delete(key)
      })

    this.#inflight.set(key, flight)
    const value = await flight
    return { value, cacheHit: 'miss' }
  }

  clear(): void {
    this.#l1.clear()
    this.#persistent?.clear()
  }

  #setL1(key: string, value: unknown, expiresAtMs: number): void {
    if (this.#l1.has(key)) this.#l1.delete(key)
    this.#l1.set(key, { value, expiresAtMs })
    while (this.#l1.size > this.#maxL1Entries) {
      const oldest = this.#l1.keys().next().value
      if (oldest === undefined) break
      this.#l1.delete(oldest)
    }
  }
}
