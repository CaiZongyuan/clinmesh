import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RetrievalProviderId } from '@clinmesh/contracts/retrieval'
import { z } from 'zod'

const retrievalSecretsSchema = z.object({
  apiKeys: z.record(z.string(), z.string().min(1).max(512)).default({}),
  updatedAt: z.string().optional(),
}).strict()

type RetrievalSecretsPayload = z.infer<typeof retrievalSecretsSchema>

function readSecrets(filePath: string): RetrievalSecretsPayload {
  if (!existsSync(filePath)) return { apiKeys: {} }
  try {
    const raw = readFileSync(filePath, 'utf8')
    if (raw.trim().length === 0) return { apiKeys: {} }
    const parsed = retrievalSecretsSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : { apiKeys: {} }
  } catch {
    return { apiKeys: {} }
  }
}

function writeSecrets(filePath: string, payload: RetrievalSecretsPayload): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const validated = retrievalSecretsSchema.parse(payload)
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(validated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(tempPath, 0o600) } catch { /* noop on Windows */ }
  renameSync(tempPath, filePath)
  try { chmodSync(filePath, 0o600) } catch { /* noop on Windows */ }
}

export interface RetrievalSecretsStore {
  getApiKey(providerId: RetrievalProviderId): string | undefined
  hasApiKey(providerId: RetrievalProviderId): boolean
  setApiKey(providerId: RetrievalProviderId, apiKey: string | null): void
}

/**
 * 0600 local secret store for optional Retrieval API keys (NCBI, Firecrawl, etc.).
 * Keys NEVER enter Operational SQLite or HTTP GET responses.
 */
export function createRetrievalSecretsStore(options: {
  readonly runtimeDataDir: string
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}): RetrievalSecretsStore {
  const filePath = join(options.runtimeDataDir, 'retrieval-secrets.json')
  const legacyResearchSecretsPath = join(options.runtimeDataDir, 'research-secrets.json')
  const env = options.env ?? process.env

  function readLegacyFallback(providerId: RetrievalProviderId): string | undefined {
    if (!existsSync(legacyResearchSecretsPath)) return undefined
    try {
      const raw = JSON.parse(readFileSync(legacyResearchSecretsPath, 'utf8')) as Record<string, unknown>
      if (providerId === 'pubmed' && typeof raw.pubmedApiKey === 'string') return raw.pubmedApiKey.trim() || undefined
      if (providerId === 'firecrawl' && typeof raw.firecrawlApiKey === 'string') return raw.firecrawlApiKey.trim() || undefined
    } catch {
      // ignore invalid legacy file
    }
    return undefined
  }

  return {
    getApiKey(providerId: RetrievalProviderId): string | undefined {
      const stored = readSecrets(filePath).apiKeys[providerId]?.trim()
      if (stored) return stored
      const legacy = readLegacyFallback(providerId)
      if (legacy) return legacy
      if (providerId === 'pubmed') return env.NCBI_API_KEY?.trim() || undefined
      if (providerId === 'firecrawl') return env.FIRECRAWL_API_KEY?.trim() || undefined
      return undefined
    },

    hasApiKey(providerId: RetrievalProviderId): boolean {
      return this.getApiKey(providerId) !== undefined
    },

    setApiKey(providerId: RetrievalProviderId, apiKey: string | null): void {
      const current = readSecrets(filePath)
      const nextKeys = { ...current.apiKeys }
      if (apiKey === null || apiKey.trim().length === 0) {
        delete nextKeys[providerId]
      } else {
        nextKeys[providerId] = apiKey.trim()
      }
      writeSecrets(filePath, {
        apiKeys: nextKeys,
        updatedAt: new Date().toISOString(),
      })
    },
  }
}
