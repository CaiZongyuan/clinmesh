import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import {
  agentDevReflectionCategorySchema,
  type AgentDevReflection,
  type AgentDevReflectionCategory,
  type AgentDevReflectionSettings,
  type AgentDevReflectionTelemetry,
  type UpdateAgentDevReflectionSettingsRequest,
} from '@clinmesh/contracts/agent-sessions'
import {
  defineDoc,
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { z } from 'zod'

export type StoredDevReflection = {
  reflectionId: string
  source: 'watchdog' | 'agent-tool'
  category: AgentDevReflectionCategory
  title: string
  symptom: string
  rootCause: string
  suggestedFix: string
  affectedTools: string[]
  telemetry: {
    turnToolCalls: number
    turnErrors: number
    turnApprovals: number
    turnDurationMs: number
    topErrorCode: string | null
  }
  status: 'pending' | 'saved' | 'dismissed'
  savedPath: string | null
  createdAt: string
}

export type StoredDevReflectionsDoc = {
  items: StoredDevReflection[]
}

export const ClinMeshDevReflectionsDoc = defineDoc<StoredDevReflectionsDoc>({
  kind: 'clinmesh.dev_reflections',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
})

export type StoredDevReflectionConfigDoc = {
  overrides: AgentDevReflectionSettings | null
  updatedAt: string | null
}

export const ClinMeshDevReflectionConfigDoc = defineDoc<StoredDevReflectionConfigDoc>({
  kind: 'clinmesh.dev_reflection_config',
  version: 1,
  scope: 'session',
  initial: () => ({
    overrides: null,
    updatedAt: null,
  }),
  checkpointWhen: () => true,
})

export interface DevReflectionConfig {
  readonly enabled?: boolean | undefined
  readonly allowModelSelfReflection?: boolean | undefined
  readonly outputDir?: string | undefined
  readonly consecutiveErrorThreshold?: number | undefined
  readonly maxTurnToolCalls?: number | undefined
  readonly maxTurnDurationMs?: number | undefined
  readonly maxTurnDurationSec?: number | undefined
  readonly minToolCallsForSlowTrigger?: number | undefined
  readonly maxTurnApprovals?: number | undefined
  readonly cooldownMinutes?: number | undefined
  readonly maxFiles?: number | undefined
  readonly maxFileBytes?: number | undefined
  readonly maxIndexBytes?: number | undefined
  readonly maxIndexLines?: number | undefined
}

export interface DevReflectionDiskWritePolicyOptions {
  readonly enabledOverride?: boolean | undefined
  readonly outputDir?: string | undefined
  readonly nodeEnv?: string | undefined
  readonly envFlag?: string | undefined
}

export interface DevReflectionDiskWriteOptions {
  readonly enabledOverride?: boolean | undefined
  readonly nodeEnv?: string | undefined
  readonly envFlag?: string | undefined
  readonly maxFiles?: number | undefined
  readonly maxFileBytes?: number | undefined
  readonly maxIndexBytes?: number | undefined
  readonly maxIndexLines?: number | undefined
}

interface TurnFrictionState {
  startedAtMs: number
  toolCalls: number
  errors: number
  approvals: number
  consecutiveErrorCount: number
  lastErrorKey: string | null
  errorCodeCounts: Map<string, number>
  affectedTools: Set<string>
  agentReflectedThisTurn: boolean
  watchdogEmittedThisTurn: boolean
}

export const DEFAULT_CONSECUTIVE_ERROR_THRESHOLD = 4
export const DEFAULT_MAX_TURN_TOOL_CALLS = 24
export const DEFAULT_MAX_TURN_DURATION_SEC = 120
export const DEFAULT_MIN_TOOL_CALLS_FOR_SLOW_TRIGGER = 6
export const DEFAULT_MAX_TURN_APPROVALS = 5
export const DEFAULT_COOLDOWN_MINUTES = 10
export const DEFAULT_ALLOW_MODEL_SELF_REFLECTION = true

export const DEFAULT_MAX_REFLECTION_FILES = 100
export const DEFAULT_MAX_REFLECTION_FILE_BYTES = 64 * 1024
export const DEFAULT_MAX_INDEX_BYTES = 512 * 1024
export const DEFAULT_MAX_INDEX_LINES = 500

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const DEV_REFLECTION_PUBLIC_DIR_LABEL = '.dev-reflections'
const DEV_REFLECTION_DISABLED_DIR_LABEL = 'disabled'
const TRUNCATION_FOOTER = '\n\n> [Truncated: exceeded max dev reflection file size]\n'

const JSON_CREDENTIAL_KEY_PATTERN =
  '(?:better-auth\\.)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token|password|passwd|secret)|(?:set-)?cookie|(?:proxy-)?authorization|x-(?:clinmesh-(?:llm|voice)-api-key|dashscope-api-key|api-key|auth-token|access-token|session-token)'

const JSON_QUOTED_CREDENTIAL_RE = new RegExp(
  `"(${JSON_CREDENTIAL_KEY_PATTERN})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*"`,
  'gi',
)

const ESCAPED_JSON_CREDENTIAL_RE = new RegExp(
  `(\\\\"(${JSON_CREDENTIAL_KEY_PATTERN})\\\\"\\s*:\\s*\\\\")(?:\\\\\\\\.|[^"\\\\])*(\\\\")`,
  'gi',
)

const HEADER_COOKIE_RE = /\b((?:set-)?cookie)[ \t]*:[ \t]*[^\r\n]+/gi
const HEADER_AUTH_RE = /\b((?:proxy-)?authorization)[ \t]*:[ \t]*[^\r\n]+/gi
const HEADER_API_KEY_RE =
  /\b(x-(?:clinmesh-(?:llm|voice)-api-key|dashscope-api-key|api-key|auth-token|access-token|session-token))[ \t]*:[ \t]*[^\r\n]+/gi

const JWT_RE = /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g
const SK_PK_KEY_RE = /(?<![A-Za-z0-9])(?:sk|pk)-[A-Za-z0-9._-]{7,}[A-Za-z0-9_-](?![A-Za-z0-9_-])/g
const GOOGLE_API_KEY_RE = /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g
const GITHUB_CLASSIC_TOKEN_RE = /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g
const GITHUB_FINE_GRAINED_TOKEN_RE = /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g
const AWS_ACCESS_KEY_RE = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g
const SLACK_TOKEN_RE = /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g
const STANDALONE_AUTH_SCHEME_RE = /\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._+/=-]{8,}/gi
const KEY_VALUE_CREDENTIAL_RE =
  /(?<![A-Za-z0-9_])((?:better-auth\.)?(?:(?:[A-Za-z0-9_.-]+_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret)|(?:bailian|dashscope)[_-]?token|token))[ \t]*([=:])[ \t]*(?!\[REDACTED\b)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;,)}\]'"<>]+)/gi

function normalizePathForComparison(targetPath: string): string {
  const resolved = resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function escapesBase(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)
}

function isPathInsideOrEqual(candidate: string, baseDir: string): boolean {
  const normCandidate = normalizePathForComparison(candidate)
  const normBase = normalizePathForComparison(baseDir)
  const rel = relative(normBase, normCandidate)
  return rel === '' || !escapesBase(rel)
}

function normalizeFlag(value: string | undefined): string | undefined {
  return value?.trim().toLowerCase()
}

export function isDevReflectionEnabled(override?: boolean): boolean {
  if (override !== undefined) return override
  const envFlag = normalizeFlag(process.env.CLINMESH_DEV_REFLECTION)
  if (envFlag === '0' || envFlag === 'false') return false
  if (envFlag === '1' || envFlag === 'true') return true
  return normalizeFlag(process.env.NODE_ENV) !== 'production'
}

export function resolveDevReflectionDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) {
    return resolve(overrideDir)
  }
  return resolve(DEFAULT_REPO_ROOT, '.dev-reflections')
}

export function isDevReflectionDiskWriteAllowed(
  options: DevReflectionDiskWritePolicyOptions = {},
): boolean {
  const targetDir = resolveDevReflectionDir(options.outputDir)
  const defaultRepoDir = resolveDevReflectionDir()
  const nodeEnv = normalizeFlag(options.nodeEnv ?? process.env.NODE_ENV)
  const envFlag = normalizeFlag(options.envFlag ?? process.env.CLINMESH_DEV_REFLECTION)

  if (options.enabledOverride === false || envFlag === '0' || envFlag === 'false') {
    return false
  }

  const explicitlyEnabled = options.enabledOverride === true || envFlag === '1' || envFlag === 'true'

  if (nodeEnv === 'test') {
    if (isPathInsideOrEqual(targetDir, defaultRepoDir)) {
      return false
    }
    return explicitlyEnabled
  }

  if (nodeEnv === 'production') {
    return explicitlyEnabled
  }

  return true
}

export function extractErrorCodeFromText(errorText: string): string {
  const codeMatch = errorText.match(/"code"\s*:\s*"([A-Z0-9_]+)"/)
  if (codeMatch?.[1]) return redactSensitiveDevText(codeMatch[1])
  if (/Validation failed/i.test(errorText)) return 'VALIDATION_FAILED'
  if (/does not exist/i.test(errorText)) return 'TOOL_NOT_FOUND'
  if (/HTTP_(\d{3})/.test(errorText)) return errorText.match(/HTTP_\d{3}/)?.[0] ?? 'HTTP_ERROR'
  if (/status"\s*:\s*(\d{3})/.test(errorText)) return `HTTP_${errorText.match(/status"\s*:\s*(\d{3})/)?.[1] ?? 'ERR'}`
  return 'TOOL_ERROR'
}

export function redactSensitiveDevText(text: string): string {
  return text
    .replaceAll(JSON_QUOTED_CREDENTIAL_RE, '"$1": "[REDACTED]"')
    .replaceAll(ESCAPED_JSON_CREDENTIAL_RE, '$1[REDACTED]$3')
    .replaceAll(HEADER_COOKIE_RE, '$1: [REDACTED]')
    .replaceAll(HEADER_AUTH_RE, '$1: [REDACTED]')
    .replaceAll(HEADER_API_KEY_RE, '$1: [REDACTED]')
    .replaceAll(JWT_RE, '[REDACTED_JWT]')
    .replaceAll(SK_PK_KEY_RE, '[REDACTED_CREDENTIAL]')
    .replaceAll(GOOGLE_API_KEY_RE, '[REDACTED_CREDENTIAL]')
    .replaceAll(GITHUB_CLASSIC_TOKEN_RE, '[REDACTED_CREDENTIAL]')
    .replaceAll(GITHUB_FINE_GRAINED_TOKEN_RE, '[REDACTED_CREDENTIAL]')
    .replaceAll(AWS_ACCESS_KEY_RE, '[REDACTED_CREDENTIAL]')
    .replaceAll(SLACK_TOKEN_RE, '[REDACTED_CREDENTIAL]')
    .replaceAll(STANDALONE_AUTH_SCHEME_RE, '[REDACTED_CREDENTIAL]')
    .replaceAll(KEY_VALUE_CREDENTIAL_RE, (_match, key: string, sep: string) =>
      `${key}${sep === ':' ? ': ' : '='}[REDACTED]`)
}

function redactAffectedTools(tools: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const rawTool of tools) {
    const cleaned = redactSensitiveDevText(rawTool).trim()
    if (cleaned.length === 0 || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
    if (result.length >= 16) break
  }
  return result
}

function redactTelemetry(telemetry: AgentDevReflectionTelemetry): AgentDevReflectionTelemetry {
  const redactedCode = telemetry.topErrorCode === null
    ? null
    : (redactSensitiveDevText(telemetry.topErrorCode).trim() || null)
  return {
    turnToolCalls: telemetry.turnToolCalls,
    turnErrors: telemetry.turnErrors,
    turnApprovals: telemetry.turnApprovals,
    turnDurationMs: telemetry.turnDurationMs,
    topErrorCode: redactedCode,
  }
}

export function redactDevReflection<T extends AgentDevReflection>(reflection: T): T {
  return {
    ...reflection,
    title: redactSensitiveDevText(reflection.title).trim() || '[REDACTED]',
    symptom: redactSensitiveDevText(reflection.symptom).trim() || '[REDACTED]',
    rootCause: redactSensitiveDevText(reflection.rootCause).trim() || '[REDACTED]',
    suggestedFix: redactSensitiveDevText(reflection.suggestedFix).trim() || '[REDACTED]',
    affectedTools: redactAffectedTools(reflection.affectedTools),
    telemetry: redactTelemetry(reflection.telemetry),
  }
}

function slugifyCategory(category: string): string {
  return category.replaceAll(/[^a-z0-9-]/gi, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 32) || 'friction'
}

function sanitizeDatePrefix(createdAt: string): string {
  const candidate = createdAt.slice(0, 10)
  if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) {
    return candidate
  }
  return new Date().toISOString().slice(0, 10)
}

function sanitizeShortId(reflectionId: string): string {
  const cleaned = reflectionId
    .replaceAll(/[^a-zA-Z0-9-]/g, '')
    .replace(/^[.-]+/, '')
    .slice(-10)
    .replace(/^[.-]+/, '')
  return cleaned.length > 0 ? cleaned : 'entry'
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
}

function sliceUtf8ByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let endIndex = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    endIndex += ch.length
  }
  return text.slice(0, endIndex)
}

function truncateUtf8ToMaxBytes(content: string, maxBytes: number): string {
  const safeMaxBytes = Math.max(64, Math.floor(maxBytes))
  if (Buffer.byteLength(content, 'utf8') <= safeMaxBytes) {
    return content
  }
  const footerBytes = Buffer.byteLength(TRUNCATION_FOOTER, 'utf8')
  if (safeMaxBytes <= footerBytes) {
    return sliceUtf8ByBytes(content, safeMaxBytes)
  }
  const budget = safeMaxBytes - footerBytes
  const prefix = sliceUtf8ByBytes(content, budget).replace(/\s+$/, '')
  return `${prefix}${TRUNCATION_FOOTER}`
}

function assertContainedPath(realBaseDir: string, candidatePath: string): void {
  const normBase = normalizePathForComparison(realBaseDir)
  const normCandidate = normalizePathForComparison(candidatePath)
  const rel = relative(normBase, normCandidate)
  if (rel === '' || escapesBase(rel)) {
    throw new Error('Invalid dev reflection path.')
  }
}

async function assertSafeTargetFile(realBaseDir: string, filePath: string): Promise<void> {
  assertContainedPath(realBaseDir, filePath)
  let stats
  try {
    stats = await lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return
    }
    throw error
  }
  if (stats.isSymbolicLink()) {
    throw new Error('Refusing to write dev reflection through symbolic link.')
  }
  if (!stats.isFile()) {
    throw new Error('Dev reflection target path is not a regular file.')
  }
  const realFile = await realpath(filePath)
  assertContainedPath(realBaseDir, realFile)
}

const OWNED_REFLECTION_CATEGORY_PATTERN = agentDevReflectionCategorySchema.options.join('|')
const OWNED_REFLECTION_FILENAME_RE = new RegExp(
  `^\\d{4}-\\d{2}-\\d{2}-(?:${OWNED_REFLECTION_CATEGORY_PATTERN})-[A-Za-z0-9][A-Za-z0-9-]{0,9}\\.md$`,
)

async function pruneOldReflectionFiles(
  realTargetDir: string,
  maxFiles: number,
  protectedFileName: string,
): Promise<void> {
  const entries = await readdir(realTargetDir, { withFileTypes: true })
  const mdFiles: Array<{ name: string; fullPath: string; mtimeMs: number }> = []

  for (const entry of entries) {
    if (!entry.isFile() || !OWNED_REFLECTION_FILENAME_RE.test(entry.name)) continue
    const candidatePath = resolve(realTargetDir, entry.name)
    assertContainedPath(realTargetDir, candidatePath)
    let stats
    try {
      stats = await lstat(candidatePath)
    } catch {
      continue
    }
    if (stats.isSymbolicLink() || !stats.isFile()) continue
    mdFiles.push({
      name: entry.name,
      fullPath: candidatePath,
      mtimeMs: stats.mtimeMs,
    })
  }

  const excess = mdFiles.length - maxFiles
  if (excess <= 0) return

  const removable = mdFiles
    .filter(item => item.name !== protectedFileName)
    .sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name))

  for (const item of removable.slice(0, excess)) {
    try {
      await unlink(item.fullPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw error
      }
    }
  }
}

const diskWriteQueueByDir = new Map<string, Promise<void>>()

async function withSerializedReflectionDir<T>(
  realTargetDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = normalizePathForComparison(realTargetDir)
  const previous = diskWriteQueueByDir.get(key) ?? Promise.resolve()
  let releaseCurrent!: () => void
  const currentGate = new Promise<void>((resolveGate) => {
    releaseCurrent = resolveGate
  })
  const tail = previous.then(() => currentGate, () => currentGate)
  diskWriteQueueByDir.set(key, tail)

  await previous.catch(() => undefined)
  try {
    return await operation()
  } finally {
    releaseCurrent()
    if (diskWriteQueueByDir.get(key) === tail) {
      diskWriteQueueByDir.delete(key)
    }
  }
}

function buildCompactIndexLine(
  sanitized: AgentDevReflection,
  fileName: string,
  maxIndexBytes: number,
): string | null {
  const safeId = sliceUtf8ByBytes(redactSensitiveDevText(sanitized.reflectionId).trim(), 64)
  const safeCreatedAt = sliceUtf8ByBytes(redactSensitiveDevText(sanitized.createdAt).trim(), 32)
  const basePayload = {
    reflectionId: safeId,
    createdAt: safeCreatedAt,
    source: sanitized.source,
    category: sanitized.category,
    title: sanitized.title,
    affectedTools: sanitized.affectedTools,
    telemetry: sanitized.telemetry,
    file: fileName,
  }
  const candidates = [
    JSON.stringify(basePayload),
    JSON.stringify({
      ...basePayload,
      title: sliceUtf8ByBytes(basePayload.title, 60),
      affectedTools: basePayload.affectedTools.slice(0, 4),
    }),
    JSON.stringify({
      reflectionId: safeId,
      createdAt: safeCreatedAt,
      source: sanitized.source,
      category: sanitized.category,
      title: sliceUtf8ByBytes(basePayload.title, 24),
      file: fileName,
    }),
    JSON.stringify({
      reflectionId: sliceUtf8ByBytes(safeId, 24),
      file: fileName,
    }),
  ]
  for (const line of candidates) {
    if (Buffer.byteLength(`${line}\n`, 'utf8') <= maxIndexBytes) {
      return line
    }
  }
  return null
}

const FALLBACK_OWNED_INDEX_FILENAME = 'dev-reflections.index.jsonl'

function isOwnedReflectionIndexLine(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false
    }
    const record = parsed as Record<string, unknown>
    return typeof record.reflectionId === 'string'
      && record.reflectionId.length > 0
      && typeof record.file === 'string'
      && OWNED_REFLECTION_FILENAME_RE.test(record.file)
  } catch {
    return false
  }
}

async function resolveOwnedIndexPath(realTargetDir: string): Promise<{
  indexPath: string
  existingLines: string[]
}> {
  const defaultIndexPath = resolve(realTargetDir, 'index.jsonl')
  await assertSafeTargetFile(realTargetDir, defaultIndexPath)

  let existingText = ''
  try {
    existingText = await readFile(defaultIndexPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      throw error
    }
    return { indexPath: defaultIndexPath, existingLines: [] }
  }

  const defaultLines = existingText
    .split(/\r?\n/)
    .filter(line => line.trim().length > 0)

  if (defaultLines.every(isOwnedReflectionIndexLine)) {
    return { indexPath: defaultIndexPath, existingLines: defaultLines }
  }

  // Existing `index.jsonl` belongs to unrelated user/tool data: never overwrite or rotate it.
  const isolatedIndexPath = resolve(realTargetDir, FALLBACK_OWNED_INDEX_FILENAME)
  await assertSafeTargetFile(realTargetDir, isolatedIndexPath)
  let isolatedText = ''
  try {
    isolatedText = await readFile(isolatedIndexPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      throw error
    }
  }
  const isolatedLines = isolatedText
    .split(/\r?\n/)
    .filter(line => line.trim().length > 0)
  return { indexPath: isolatedIndexPath, existingLines: isolatedLines }
}

async function appendAndRotateIndexJsonl(
  ownedIndex: { indexPath: string; existingLines: string[] },
  indexLine: string | null,
  maxIndexLines: number,
  maxIndexBytes: number,
): Promise<void> {
  const { indexPath, existingLines } = ownedIndex

  const combined = indexLine === null ? existingLines : [...existingLines, indexLine]
  const lineCapped = combined.slice(-maxIndexLines)
  const keptReversed: string[] = []
  let totalBytes = 0

  for (let i = lineCapped.length - 1; i >= 0; i -= 1) {
    const line = lineCapped[i]
    if (line === undefined) continue
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1
    if (lineBytes > maxIndexBytes) {
      continue
    }
    if (totalBytes + lineBytes > maxIndexBytes) {
      break
    }
    keptReversed.push(line)
    totalBytes += lineBytes
  }

  const finalLines = keptReversed.reverse()
  const nextContent = finalLines.length > 0 ? `${finalLines.join('\n')}\n` : ''
  await writeFile(indexPath, nextContent, 'utf8')
}

export function buildDefaultDevReflectionSettings(config: DevReflectionConfig = {}): AgentDevReflectionSettings {
  const durationSecFromConfig = config.maxTurnDurationSec !== undefined
    ? config.maxTurnDurationSec
    : config.maxTurnDurationMs !== undefined
      ? Math.round(config.maxTurnDurationMs / 1_000)
      : DEFAULT_MAX_TURN_DURATION_SEC
  return {
    enabled: isDevReflectionEnabled(config.enabled),
    allowModelSelfReflection: config.allowModelSelfReflection ?? DEFAULT_ALLOW_MODEL_SELF_REFLECTION,
    consecutiveErrorThreshold: clampInt(config.consecutiveErrorThreshold ?? DEFAULT_CONSECUTIVE_ERROR_THRESHOLD, 2, 15),
    maxTurnToolCalls: clampInt(config.maxTurnToolCalls ?? DEFAULT_MAX_TURN_TOOL_CALLS, 6, 60),
    maxTurnDurationSec: clampInt(durationSecFromConfig, 15, 600),
    minToolCallsForSlowTrigger: clampInt(config.minToolCallsForSlowTrigger ?? DEFAULT_MIN_TOOL_CALLS_FOR_SLOW_TRIGGER, 1, 30),
    maxTurnApprovals: clampInt(config.maxTurnApprovals ?? DEFAULT_MAX_TURN_APPROVALS, 2, 15),
    cooldownMinutes: clampInt(config.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES, 0, 120),
  }
}

export function formatDevReflectionMarkdown(
  reflection: AgentDevReflection,
  meta: { roleCode: string; sessionId: string },
): string {
  const sanitized = redactDevReflection(reflection)
  const safe = (s: string) => redactSensitiveDevText(s).trim()
  const lines = [
    `# 开发反思工单：${sanitized.title}`,
    '',
    `- **ID**：\`${safe(sanitized.reflectionId)}\``,
    `- **时间**：${safe(sanitized.createdAt)}`,
    `- **来源**：${sanitized.source === 'watchdog' ? '自动摩擦探针（Dev Watchdog）' : '助手主动自检（dev_reflect_friction）'}`,
    `- **分类**：\`${sanitized.category}\``,
    `- **角色 / 会话**：\`${safe(meta.roleCode)}\` / \`${safe(meta.sessionId)}\``,
    `- **受影响工具**：${sanitized.affectedTools.length > 0 ? sanitized.affectedTools.map(t => `\`${t}\``).join('、') : '未指定'}`,
    '',
    '## 运行遥测',
    '',
    `- 本轮工具调用：${sanitized.telemetry.turnToolCalls} 次`,
    `- 本轮失败次数：${sanitized.telemetry.turnErrors} 次（高频错误码：\`${sanitized.telemetry.topErrorCode ?? '无'}\`）`,
    `- 本轮审批弹窗：${sanitized.telemetry.turnApprovals} 次`,
    `- 本轮耗时：${(sanitized.telemetry.turnDurationMs / 1_000).toFixed(1)}s`,
    '',
    '## 现象摘要',
    '',
    sanitized.symptom,
    '',
    '## 根因判断',
    '',
    sanitized.rootCause,
    '',
    '## 建议优化方案',
    '',
    sanitized.suggestedFix,
    '',
  ]
  return `${lines.join('\n')}\n`
}

export async function persistDevReflectionToDisk(
  outputDir: string,
  reflection: AgentDevReflection,
  meta: { roleCode: string; sessionId: string },
  options?: DevReflectionDiskWriteOptions,
): Promise<string | null> {
  if (!isDevReflectionDiskWriteAllowed({
    enabledOverride: options?.enabledOverride,
    outputDir,
    nodeEnv: options?.nodeEnv,
    envFlag: options?.envFlag,
  })) {
    return null
  }

  const targetDir = resolveDevReflectionDir(outputDir)
  const effectiveNodeEnv = normalizeFlag(options?.nodeEnv ?? process.env.NODE_ENV)
  const realDefaultRepoDir = effectiveNodeEnv === 'test'
    ? await realpath(resolveDevReflectionDir()).catch(() => resolveDevReflectionDir())
    : null

  // Inspect targetDir and its nearest existing ancestor BEFORE creating any directory so
  // symlinked parents cannot escape or create subdirectories inside repo .dev-reflections/.
  const missingSegments: string[] = []
  let probeDir = targetDir
  while (true) {
    try {
      const stats = await lstat(probeDir)
      if (stats.isSymbolicLink()) {
        throw new Error('Dev reflection directory must not be a symbolic link.')
      }
      const realProbe = await realpath(probeDir)
      const projectedRealTarget = missingSegments.length > 0
        ? resolve(realProbe, ...missingSegments.toReversed())
        : realProbe
      if (realDefaultRepoDir !== null && isPathInsideOrEqual(projectedRealTarget, realDefaultRepoDir)) {
        return null
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw error
      }
      const parent = dirname(probeDir)
      if (parent === probeDir) break
      const seg = relative(parent, probeDir)
      if (seg.length > 0) missingSegments.push(seg)
      probeDir = parent
    }
  }

  await mkdir(targetDir, { recursive: true })
  const realTargetDir = await realpath(targetDir)

  if (realDefaultRepoDir !== null && isPathInsideOrEqual(realTargetDir, realDefaultRepoDir)) {
    return null
  }

  const sanitized = redactDevReflection(reflection)
  const datePrefix = sanitizeDatePrefix(sanitized.createdAt)
  const shortId = sanitizeShortId(sanitized.reflectionId)
  const fileName = `${datePrefix}-${slugifyCategory(sanitized.category)}-${shortId}.md`
  const fullPath = resolve(realTargetDir, fileName)

  const maxFiles = Math.max(1, Math.floor(options?.maxFiles ?? DEFAULT_MAX_REFLECTION_FILES))
  const maxFileBytes = Math.max(64, Math.floor(options?.maxFileBytes ?? DEFAULT_MAX_REFLECTION_FILE_BYTES))
  const maxIndexLines = Math.max(1, Math.floor(options?.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES))
  const maxIndexBytes = Math.max(128, Math.floor(options?.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES))

  const markdown = truncateUtf8ToMaxBytes(formatDevReflectionMarkdown(sanitized, meta), maxFileBytes)
  const indexLine = buildCompactIndexLine(sanitized, fileName, maxIndexBytes)

  await withSerializedReflectionDir(realTargetDir, async () => {
    await assertSafeTargetFile(realTargetDir, fullPath)
    const ownedIndex = await resolveOwnedIndexPath(realTargetDir)
    await writeFile(fullPath, markdown, 'utf8')
    await pruneOldReflectionFiles(realTargetDir, maxFiles, fileName)
    await appendAndRotateIndexJsonl(ownedIndex, indexLine, maxIndexLines, maxIndexBytes)
  })

  const realRepoRoot = await realpath(DEFAULT_REPO_ROOT).catch(() => DEFAULT_REPO_ROOT)
  const rawRelToRepo = relative(realRepoRoot, fullPath)
  if (rawRelToRepo === '' || escapesBase(rawRelToRepo)) {
    return fileName
  }
  return rawRelToRepo.replaceAll('\\', '/')
}

const devReflectToolInputSchema = z.object({
  category: agentDevReflectionCategorySchema,
  title: z.string().trim().min(1).max(200),
  symptom: z.string().trim().min(1).max(1_500),
  rootCause: z.string().trim().min(1).max(1_500),
  suggestedFix: z.string().trim().min(1).max(1_500),
  affectedTools: z.array(z.string().trim().min(1)).max(16).optional(),
}).strict()

export interface DevReflectionRuntime {
  readonly enabled: boolean
  readonly outputDir: string
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  isEnabled: () => boolean
  isModelSelfReflectionActive: () => boolean
  canPersistToDisk: () => boolean
  getPublicOutputDirLabel: () => string
  persistToDisk: (
    reflection: AgentDevReflection,
    meta: { roleCode: string; sessionId: string },
  ) => Promise<string | null>
  getSettings: () => AgentDevReflectionSettings
  getDefaultSettings: () => AgentDevReflectionSettings
  updateSettings: (patch: UpdateAgentDevReflectionSettingsRequest) => AgentDevReflectionSettings
  resetSettings: () => AgentDevReflectionSettings
  startTurn: (conversationId: number) => void
  recordToolOutcome: (
    conversationId: number,
    toolName: string,
    ok: boolean,
    errorText?: string,
  ) => string | null
  recordApprovalParked: (conversationId: number, operationId: string) => void
  getTelemetry: (conversationId: number) => AgentDevReflectionTelemetry
  buildFallbackWatchdogReflection: (conversationId: number) => StoredDevReflection | null
  clearConversation: (conversationId: number) => void
}

export function createDevReflectionRuntime(config: DevReflectionConfig = {}): DevReflectionRuntime {
  const outputDir = resolveDevReflectionDir(config.outputDir)
  const defaultSettings: AgentDevReflectionSettings = buildDefaultDevReflectionSettings(config)
  let currentSettings: AgentDevReflectionSettings = { ...defaultSettings }

  const stateByConversation = new Map<number, TurnFrictionState>()
  const lastWatchdogAtByConversation = new Map<number, number>()

  const canPersistToDisk = (): boolean =>
    currentSettings.enabled
    && isDevReflectionDiskWriteAllowed({
      enabledOverride: config.enabled,
      outputDir,
    })

  const getPublicOutputDirLabel = (): string =>
    canPersistToDisk() ? DEV_REFLECTION_PUBLIC_DIR_LABEL : DEV_REFLECTION_DISABLED_DIR_LABEL

  const persistToDisk = async (
    reflection: AgentDevReflection,
    meta: { roleCode: string; sessionId: string },
  ): Promise<string | null> => {
    if (!canPersistToDisk()) {
      return null
    }
    return persistDevReflectionToDisk(outputDir, reflection, meta, {
      enabledOverride: config.enabled,
      maxFiles: config.maxFiles,
      maxFileBytes: config.maxFileBytes,
      maxIndexBytes: config.maxIndexBytes,
      maxIndexLines: config.maxIndexLines,
    })
  }

  const getOrCreateState = (conversationId: number): TurnFrictionState => {
    let st = stateByConversation.get(conversationId)
    if (st === undefined) {
      st = {
        startedAtMs: Date.now(),
        toolCalls: 0,
        errors: 0,
        approvals: 0,
        consecutiveErrorCount: 0,
        lastErrorKey: null,
        errorCodeCounts: new Map(),
        affectedTools: new Set(),
        agentReflectedThisTurn: false,
        watchdogEmittedThisTurn: false,
      }
      stateByConversation.set(conversationId, st)
    }
    return st
  }

  const getTelemetry = (conversationId: number): AgentDevReflectionTelemetry => {
    const st = stateByConversation.get(conversationId)
    if (st === undefined) {
      return {
        turnToolCalls: 0,
        turnErrors: 0,
        turnApprovals: 0,
        turnDurationMs: 0,
        topErrorCode: null,
      }
    }
    let topCode: string | null = null
    let topCount = 0
    for (const [code, count] of st.errorCodeCounts.entries()) {
      if (count > topCount) {
        topCount = count
        topCode = code
      }
    }
    return redactTelemetry({
      turnToolCalls: st.toolCalls,
      turnErrors: st.errors,
      turnApprovals: st.approvals,
      turnDurationMs: Math.max(0, Date.now() - st.startedAtMs),
      topErrorCode: topCode,
    })
  }

  const startTurn = (conversationId: number): void => {
    if (!currentSettings.enabled) return
    stateByConversation.set(conversationId, {
      startedAtMs: Date.now(),
      toolCalls: 0,
      errors: 0,
      approvals: 0,
      consecutiveErrorCount: 0,
      lastErrorKey: null,
      errorCodeCounts: new Map(),
      affectedTools: new Set(),
      agentReflectedThisTurn: false,
      watchdogEmittedThisTurn: false,
    })
  }

  const recordToolOutcome = (
    conversationId: number,
    toolName: string,
    ok: boolean,
    errorText?: string,
  ): string | null => {
    if (!currentSettings.enabled) return null
    const st = getOrCreateState(conversationId)
    st.toolCalls += 1
    if (ok) {
      st.consecutiveErrorCount = 0
      st.lastErrorKey = null
      return null
    }

    const safeToolName = redactSensitiveDevText(toolName).trim() || 'unknown_tool'
    st.errors += 1
    st.affectedTools.add(safeToolName)
    const code = extractErrorCodeFromText(errorText ?? '')
    st.errorCodeCounts.set(code, (st.errorCodeCounts.get(code) ?? 0) + 1)
    const key = `${safeToolName}:${code}`
    if (st.lastErrorKey === key) {
      st.consecutiveErrorCount += 1
    } else {
      st.lastErrorKey = key
      st.consecutiveErrorCount = 1
    }

    const reflectInstruction = currentSettings.allowModelSelfReflection
      ? '，并调用 dev_reflect_friction 记录根因与优化建议（待开发者在设置或侧栏确认是否写入 .dev-reflections/）。'
      : '，系统将自动在开发反思面板记录本次遥测供开发者排查。'

    if (st.consecutiveErrorCount >= currentSettings.consecutiveErrorThreshold) {
      return `[DEV-WATCHDOG] 工具 ${safeToolName} 已连续 ${st.consecutiveErrorCount} 次触发 ${code}。请立即停止重复试探循环，向用户简要说明卡点${reflectInstruction}`
    }
    if (st.toolCalls >= currentSettings.maxTurnToolCalls && st.errors >= 3) {
      return `[DEV-WATCHDOG] 本轮工具调用已达 ${st.toolCalls} 次（失败 ${st.errors} 次）。建议先收束回复${reflectInstruction}`
    }
    return null
  }

  const recordApprovalParked = (conversationId: number, operationId: string): void => {
    if (!currentSettings.enabled) return
    const st = getOrCreateState(conversationId)
    st.approvals += 1
    st.affectedTools.add(redactSensitiveDevText(operationId).trim() || 'unknown_operation')
  }

  const buildFallbackWatchdogReflection = (conversationId: number): StoredDevReflection | null => {
    if (!currentSettings.enabled) return null
    const st = stateByConversation.get(conversationId)
    if (st === undefined || st.agentReflectedThisTurn || st.watchdogEmittedThisTurn) {
      return null
    }
    const telemetry = getTelemetry(conversationId)
    const isApprovalFatigue = telemetry.turnApprovals >= currentSettings.maxTurnApprovals
    const isRepeatedError = telemetry.turnErrors >= currentSettings.consecutiveErrorThreshold
    // Duration alone never fires on pure LLM text/visualization streaming (requires actual tool churn).
    const isSlowOrLoop = telemetry.turnToolCalls >= currentSettings.maxTurnToolCalls
      || (
        telemetry.turnToolCalls >= currentSettings.minToolCallsForSlowTrigger
        && telemetry.turnDurationMs >= currentSettings.maxTurnDurationSec * 1_000
      )

    if (!isApprovalFatigue && !isRepeatedError && !isSlowOrLoop) {
      return null
    }

    const now = Date.now()
    const cooldownMs = currentSettings.cooldownMinutes * 60_000
    const lastEmittedAt = lastWatchdogAtByConversation.get(conversationId)
    if (cooldownMs > 0 && lastEmittedAt !== undefined && now - lastEmittedAt < cooldownMs) {
      return null
    }

    st.watchdogEmittedThisTurn = true
    lastWatchdogAtByConversation.set(conversationId, now)
    const affectedTools = redactAffectedTools([...st.affectedTools]).slice(0, 12)

    let category: AgentDevReflectionCategory = 'slow-loop'
    let title = '本轮工具执行偏慢或调用链过长'
    let symptom = `本轮共执行 ${telemetry.turnToolCalls} 次工具调用、耗时 ${(telemetry.turnDurationMs / 1_000).toFixed(1)}s。`
    let rootCause = '模型需要多次零散查询或重试才能凑齐接口前置字段/版本信息。'
    let suggestedFix = '检查高频场景是否缺少聚合快捷宏，或精简慢查询输出字段并补充 Playbook 引导。'

    if (isApprovalFatigue) {
      category = 'approval-fatigue'
      title = `单轮连续触发 ${telemetry.turnApprovals} 次医生确认弹窗`
      symptom = `本轮连续挂起 ${telemetry.turnApprovals} 次审批卡片，造成反复打断。`
      rootCause = '多项临床提交被拆分为逐条调用，未合并通过 batch_confirm_clinical_orders 一次确认。'
      suggestedFix = '将该组合流程纳入 batch_confirm_clinical_orders 或在系统提示词中强化批量提交优先级。'
    } else if (isRepeatedError) {
      const topCode = telemetry.topErrorCode ?? 'TOOL_ERROR'
      category = topCode.includes('CONFLICT') || topCode.includes('VERSION')
        ? 'version-conflict'
        : topCode === 'VALIDATION_FAILED'
          ? 'schema-friction'
          : 'tool-error'
      title = `工具连续出错（${topCode} × ${telemetry.turnErrors}）`
      symptom = `本轮工具调用出错 ${telemetry.turnErrors} 次（最高频错误：${topCode}），涉及：${affectedTools.join('、') || '未知工具'}。`
      rootCause = category === 'version-conflict'
        ? '上游查询可能遗漏了乐观锁版本号字段，或写操作后未刷新最新版本。'
        : category === 'schema-friction'
          ? '工具输入校验规则过严或缺少清晰示例，导致模型反复传参失败。'
          : '目标工具接口返回错误，可能需要改进错误提示或补充前置校验宏。'
      suggestedFix = '检查受影响工具的输入 schema 与输出精简逻辑（compactHisOperationOutput），确保关键版本号与有效枚举值完整透出。'
    }

    return {
      reflectionId: `refl-${randomUUID().slice(0, 12)}`,
      source: 'watchdog',
      category,
      title: redactSensitiveDevText(title).trim().slice(0, 160) || '[REDACTED]',
      symptom: redactSensitiveDevText(symptom).trim().slice(0, 1_000) || '[REDACTED]',
      rootCause: redactSensitiveDevText(rootCause).trim().slice(0, 1_200) || '[REDACTED]',
      suggestedFix: redactSensitiveDevText(suggestedFix).trim().slice(0, 1_200) || '[REDACTED]',
      affectedTools,
      telemetry,
      status: 'pending',
      savedPath: null,
      createdAt: new Date(now).toISOString(),
    }
  }

  const devReflectParams = {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: [
          'missing-field',
          'schema-friction',
          'version-conflict',
          'approval-fatigue',
          'slow-loop',
          'ui-bridge-mismatch',
          'prompt-gap',
          'tool-error',
        ],
      },
      title: { type: 'string', description: '一句话概括问题标题（≤ 40 字）' },
      symptom: { type: 'string', description: '具体卡点现象（如某工具连续 409 或缺少某字段）' },
      rootCause: { type: 'string', description: '根因分析（指出缺失字段、不合理校验或缺少聚合宏）' },
      suggestedFix: { type: 'string', description: '可直接落地的研发优化建议（指明工具名、字段或 Playbook 改进点）' },
      affectedTools: {
        type: 'array',
        items: { type: 'string' },
        description: '涉及的工具名称列表',
      },
    },
    required: ['category', 'title', 'symptom', 'rootCause', 'suggestedFix'],
    additionalProperties: false,
  }

  const devReflectTool: ToolRegistration = defineTool({
    name: 'dev_reflect_friction',
    description: '【仅开发模式 · 严格克制】仅在遭遇同一工具连续多次失败、收到 [DEV-WATCHDOG] 熔断提示或严重接口契约阻断时调用；普通单次重试、长文本或可视化生成耗时切勿调用。严禁包含真实患者敏感隐私或密钥。',
    parameters: devReflectParams,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api, context) => {
      if (!currentSettings.enabled || !currentSettings.allowModelSelfReflection) {
        return {
          output: [{
            type: 'text',
            text: JSON.stringify({ ok: false, message: '开发模式工具反思当前已在设置中关闭。' }),
          }],
        }
      }
      const parsed = devReflectToolInputSchema.safeParse(raw ?? {})
      if (!parsed.success) {
        return {
          output: [{
            type: 'text',
            text: JSON.stringify({ ok: false, error: '开发反思参数格式无效。' }),
          }],
          isError: true,
        }
      }
      const input = parsed.data
      const st = getOrCreateState(api.conversationId)
      st.agentReflectedThisTurn = true
      const telemetry = getTelemetry(api.conversationId)
      const affected = redactAffectedTools([
        ...(input.affectedTools ?? []),
        ...st.affectedTools,
      ]).slice(0, 12)

      const record: StoredDevReflection = {
        reflectionId: `refl-${randomUUID().slice(0, 12)}`,
        source: 'agent-tool',
        category: input.category,
        title: redactSensitiveDevText(input.title).trim().slice(0, 140) || '[REDACTED]',
        symptom: redactSensitiveDevText(input.symptom).trim().slice(0, 900) || '[REDACTED]',
        rootCause: redactSensitiveDevText(input.rootCause).trim().slice(0, 1_100) || '[REDACTED]',
        suggestedFix: redactSensitiveDevText(input.suggestedFix).trim().slice(0, 1_100) || '[REDACTED]',
        affectedTools: affected,
        telemetry,
        status: 'pending',
        savedPath: null,
        createdAt: new Date(api.now()).toISOString(),
      }

      await api.commit(async (tx) => {
        const doc = await tx.doc(ClinMeshDevReflectionsDoc, api.conversationId)
        doc.items = [...doc.items.slice(-23), record]
      }, context)

      return {
        output: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            reflectionId: record.reflectionId,
            message: '已生成开发模式反思卡片，可在对话侧栏或「设置 → 开发者 → 工具调用反思」查看并确认是否写入 .dev-reflections/。',
          }),
        }],
      }
    },
  })

  // Always register tool inside extension so runtime settings toggles take effect immediately without restart.
  const tools: readonly ToolRegistration[] = [devReflectTool]
  const extension = defineExtension({
    name: 'clinmesh.dev_reflection',
    tools,
  })

  const updateSettings = (patch: UpdateAgentDevReflectionSettingsRequest): AgentDevReflectionSettings => {
    currentSettings = {
      enabled: patch.enabled ?? currentSettings.enabled,
      allowModelSelfReflection: patch.allowModelSelfReflection ?? currentSettings.allowModelSelfReflection,
      consecutiveErrorThreshold: patch.consecutiveErrorThreshold !== undefined
        ? clampInt(patch.consecutiveErrorThreshold, 2, 15)
        : currentSettings.consecutiveErrorThreshold,
      maxTurnToolCalls: patch.maxTurnToolCalls !== undefined
        ? clampInt(patch.maxTurnToolCalls, 6, 60)
        : currentSettings.maxTurnToolCalls,
      maxTurnDurationSec: patch.maxTurnDurationSec !== undefined
        ? clampInt(patch.maxTurnDurationSec, 15, 600)
        : currentSettings.maxTurnDurationSec,
      minToolCallsForSlowTrigger: patch.minToolCallsForSlowTrigger !== undefined
        ? clampInt(patch.minToolCallsForSlowTrigger, 1, 30)
        : currentSettings.minToolCallsForSlowTrigger,
      maxTurnApprovals: patch.maxTurnApprovals !== undefined
        ? clampInt(patch.maxTurnApprovals, 2, 15)
        : currentSettings.maxTurnApprovals,
      cooldownMinutes: patch.cooldownMinutes !== undefined
        ? clampInt(patch.cooldownMinutes, 0, 120)
        : currentSettings.cooldownMinutes,
    }
    return { ...currentSettings }
  }

  const resetSettings = (): AgentDevReflectionSettings => {
    currentSettings = { ...defaultSettings }
    return { ...currentSettings }
  }

  return {
    get enabled() {
      return currentSettings.enabled
    },
    outputDir,
    extension,
    tools,
    isEnabled: () => currentSettings.enabled,
    isModelSelfReflectionActive: () => currentSettings.enabled && currentSettings.allowModelSelfReflection,
    canPersistToDisk,
    getPublicOutputDirLabel,
    persistToDisk,
    getSettings: () => ({ ...currentSettings }),
    getDefaultSettings: () => ({ ...defaultSettings }),
    updateSettings,
    resetSettings,
    startTurn,
    recordToolOutcome,
    recordApprovalParked,
    getTelemetry,
    buildFallbackWatchdogReflection,
    clearConversation: (conversationId: number) => {
      stateByConversation.delete(conversationId)
      lastWatchdogAtByConversation.delete(conversationId)
    },
  }
}
