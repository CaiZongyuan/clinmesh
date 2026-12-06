import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { ResearchSecretsPort, ResearchSecretsUpdate } from '../ports.ts'

const localResearchSecretsFileSchema = z.object({
  pubmedApiKey: z.string().min(1).max(512).optional(),
  firecrawlApiKey: z.string().min(1).max(512).optional(),
  trustedFirecrawlBaseUrl: z.string().url().optional(),
  updatedAt: z.string().optional(),
}).strict()

type LocalResearchSecretsFile = z.infer<typeof localResearchSecretsFileSchema>

function readLocalSecretsFile(filePath: string): LocalResearchSecretsFile {
  if (!existsSync(filePath)) return {}
  try {
    const raw = readFileSync(filePath, 'utf8')
    if (raw.trim().length === 0) return {}
    const parsed = localResearchSecretsFileSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

function writeLocalSecretsFile(filePath: string, data: LocalResearchSecretsFile): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const validated = localResearchSecretsFileSchema.parse(data)
  const payload = `${JSON.stringify(validated, null, 2)}\n`
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(tempPath, 0o600)
  } catch {
    // Best-effort on platforms where POSIX mode bits are ignored
  }
  renameSync(tempPath, filePath)
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // Best-effort on platforms where POSIX mode bits are ignored
  }
}

export interface CreateLocalResearchSecretsPortOptions {
  readonly runtimeDataDir: string
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly filename?: string | undefined
}

/**
 * Protected local file secret store (`0o600`) for admin-configured NCBI and Firecrawl keys.
 * Falls back to `env.NCBI_API_KEY` / `env.FIRECRAWL_API_KEY` when no local override is stored.
 * Secrets are NEVER stored in Operational SQLite and NEVER echoed in API responses.
 */
export function createLocalResearchSecretsPort(
  options: CreateLocalResearchSecretsPortOptions,
): ResearchSecretsPort {
  const filePath = join(options.runtimeDataDir, options.filename ?? 'research-secrets.json')
  const env = options.env ?? process.env

  return {
    getPubmedApiKey(): string | undefined {
      const local = readLocalSecretsFile(filePath).pubmedApiKey?.trim()
      if (local && local.length > 0) return local
      const fromEnv = env.NCBI_API_KEY?.trim()
      return fromEnv && fromEnv.length > 0 ? fromEnv : undefined
    },

    getFirecrawlApiKey(): string | undefined {
      const local = readLocalSecretsFile(filePath).firecrawlApiKey?.trim()
      if (local && local.length > 0) return local
      const fromEnv = env.FIRECRAWL_API_KEY?.trim()
      return fromEnv && fromEnv.length > 0 ? fromEnv : undefined
    },

    isTrustedFirecrawlBaseUrl(normalizedBaseUrl: string): boolean {
      const stored = readLocalSecretsFile(filePath)
      if (!stored.trustedFirecrawlBaseUrl) return false
      return stored.trustedFirecrawlBaseUrl.replace(/\/+$/, '') === normalizedBaseUrl.replace(/\/+$/, '')
    },

    setSecrets(input: ResearchSecretsUpdate): void {
      const current = readLocalSecretsFile(filePath)
      const next: LocalResearchSecretsFile = {
        ...(current.pubmedApiKey ? { pubmedApiKey: current.pubmedApiKey } : {}),
        ...(current.firecrawlApiKey ? { firecrawlApiKey: current.firecrawlApiKey } : {}),
        ...(current.trustedFirecrawlBaseUrl ? { trustedFirecrawlBaseUrl: current.trustedFirecrawlBaseUrl } : {}),
      }

      if (input.pubmedApiKey === null) {
        delete next.pubmedApiKey
      } else if (typeof input.pubmedApiKey === 'string') {
        const trimmed = input.pubmedApiKey.trim()
        if (trimmed.length > 0) next.pubmedApiKey = trimmed
        else delete next.pubmedApiKey
      }

      if (input.firecrawlApiKey === null) {
        delete next.firecrawlApiKey
      } else if (typeof input.firecrawlApiKey === 'string') {
        const trimmed = input.firecrawlApiKey.trim()
        if (trimmed.length > 0) next.firecrawlApiKey = trimmed
        else delete next.firecrawlApiKey
      }

      if (input.trustedFirecrawlBaseUrl === null) {
        delete next.trustedFirecrawlBaseUrl
      } else if (typeof input.trustedFirecrawlBaseUrl === 'string') {
        const trimmed = input.trustedFirecrawlBaseUrl.trim().replace(/\/+$/, '')
        if (trimmed.length > 0) next.trustedFirecrawlBaseUrl = trimmed
        else delete next.trustedFirecrawlBaseUrl
      }

      next.updatedAt = new Date().toISOString()
      writeLocalSecretsFile(filePath, next)
    },
  }
}
