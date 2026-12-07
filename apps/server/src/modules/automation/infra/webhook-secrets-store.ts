import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const webhookSecretsSchema = z.object({
  urls: z.record(z.string(), z.string().url()).default({}),
  updatedAt: z.string().optional(),
}).strict()

type WebhookSecretsFile = z.infer<typeof webhookSecretsSchema>

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) return true
  const ipKind = isIP(lower)
  if (ipKind === 4) {
    const [a, b] = lower.split('.').map(n => Number.parseInt(n, 10))
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true
  }
  if (ipKind === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true
  }
  return false
}

export function assertSafeWebhookUrl(rawUrl: string, allowLoopback = false): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Webhook 地址格式不正确。')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook 地址不允许内嵌用户名或密码。')
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1'
  if (parsed.protocol !== 'https:' && !(allowLoopback && parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Webhook 仅允许 HTTPS 协议。')
  }
  if (!isLoopback && isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(`出于安全策略，已拦截指向内网或私网地址的 Webhook：${parsed.hostname}`)
  }
  return parsed
}

function readFileSafe(filePath: string): WebhookSecretsFile {
  if (!existsSync(filePath)) return { urls: {} }
  try {
    const raw = readFileSync(filePath, 'utf8')
    if (raw.trim().length === 0) return { urls: {} }
    const parsed = webhookSecretsSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : { urls: {} }
  } catch {
    return { urls: {} }
  }
}

function writeFileSafe(filePath: string, data: WebhookSecretsFile): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const validated = webhookSecretsSchema.parse(data)
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(validated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(tempPath, 0o600) } catch { /* noop */ }
  renameSync(tempPath, filePath)
  try { chmodSync(filePath, 0o600) } catch { /* noop */ }
}

export interface WebhookSecretsStore {
  getUrl(channelId: string): string | undefined
  setUrl(channelId: string, url: string): void
  deleteUrl(channelId: string): void
}

export function createWebhookSecretsStore(runtimeDataDir: string): WebhookSecretsStore {
  const filePath = join(runtimeDataDir, 'automation-webhooks.json')
  return {
    getUrl(channelId: string): string | undefined {
      return readFileSafe(filePath).urls[channelId]
    },
    setUrl(channelId: string, url: string): void {
      const current = readFileSafe(filePath)
      writeFileSafe(filePath, {
        urls: { ...current.urls, [channelId]: url },
        updatedAt: new Date().toISOString(),
      })
    },
    deleteUrl(channelId: string): void {
      const current = readFileSafe(filePath)
      const next = { ...current.urls }
      delete next[channelId]
      writeFileSafe(filePath, { urls: next, updatedAt: new Date().toISOString() })
    },
  }
}
