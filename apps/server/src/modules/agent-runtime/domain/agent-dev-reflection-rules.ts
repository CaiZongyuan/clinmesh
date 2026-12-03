import {
  agentDevReflectionCategorySchema,
  type AgentDevReflection,
  type AgentDevReflectionCategory,
  type AgentDevReflectionSettings,
  type AgentDevReflectionTelemetry,
} from '@clinmesh/contracts/agent-sessions'
import { defineDoc } from '@earendil-works/pi-durable'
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

export const DEV_REFLECTION_PUBLIC_DIR_LABEL = '.dev-reflections'
export const DEV_REFLECTION_DISABLED_DIR_LABEL = 'disabled'

const OWNED_REFLECTION_CATEGORY_PATTERN = agentDevReflectionCategorySchema.options.join('|')
export const OWNED_REFLECTION_FILENAME_RE = new RegExp(
  `^\\d{4}-\\d{2}-\\d{2}-(?:${OWNED_REFLECTION_CATEGORY_PATTERN})-[A-Za-z0-9][A-Za-z0-9-]{0,9}\\.md$`,
)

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

export const devReflectToolInputSchema = z.object({
  category: agentDevReflectionCategorySchema,
  title: z.string().trim().min(1).max(200),
  symptom: z.string().trim().min(1).max(1_500),
  rootCause: z.string().trim().min(1).max(1_500),
  suggestedFix: z.string().trim().min(1).max(1_500),
  affectedTools: z.array(z.string().trim().min(1)).max(16).optional(),
}).strict()

export function normalizeDevReflectionFlag(value: string | undefined): string | undefined {
  return value?.trim().toLowerCase()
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

export function redactAffectedTools(tools: readonly string[]): string[] {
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

export function redactTelemetry(telemetry: AgentDevReflectionTelemetry): AgentDevReflectionTelemetry {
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

export function slugifyDevReflectionCategory(category: string): string {
  return category.replaceAll(/[^a-z0-9-]/gi, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 32) || 'friction'
}

export function sanitizeDatePrefix(createdAt: string): string {
  const candidate = createdAt.slice(0, 10)
  if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) {
    return candidate
  }
  return new Date().toISOString().slice(0, 10)
}

export function sanitizeShortId(reflectionId: string): string {
  const cleaned = reflectionId
    .replaceAll(/[^a-zA-Z0-9-]/g, '')
    .replace(/^[.-]+/, '')
    .slice(-10)
    .replace(/^[.-]+/, '')
  return cleaned.length > 0 ? cleaned : 'entry'
}

export function clampDevReflectionInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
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
