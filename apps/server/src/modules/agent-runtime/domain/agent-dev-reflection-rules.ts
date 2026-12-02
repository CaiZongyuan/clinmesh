import {
  agentDevReflectionCategorySchema,
  type AgentDevReflection,
  type AgentDevReflectionCategory,
  type AgentDevReflectionSettings,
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
  readonly enabled?: boolean
  readonly allowModelSelfReflection?: boolean
  readonly outputDir?: string
  readonly consecutiveErrorThreshold?: number
  readonly maxTurnToolCalls?: number
  readonly maxTurnDurationMs?: number
  readonly maxTurnDurationSec?: number
  readonly minToolCallsForSlowTrigger?: number
  readonly maxTurnApprovals?: number
  readonly cooldownMinutes?: number
}

export const DEFAULT_CONSECUTIVE_ERROR_THRESHOLD = 4
export const DEFAULT_MAX_TURN_TOOL_CALLS = 24
export const DEFAULT_MAX_TURN_DURATION_SEC = 120
export const DEFAULT_MIN_TOOL_CALLS_FOR_SLOW_TRIGGER = 6
export const DEFAULT_MAX_TURN_APPROVALS = 5
export const DEFAULT_COOLDOWN_MINUTES = 10
export const DEFAULT_ALLOW_MODEL_SELF_REFLECTION = true

export const devReflectToolInputSchema = z.object({
  category: agentDevReflectionCategorySchema,
  title: z.string().trim().min(1).max(200),
  symptom: z.string().trim().min(1).max(1_500),
  rootCause: z.string().trim().min(1).max(1_500),
  suggestedFix: z.string().trim().min(1).max(1_500),
  affectedTools: z.array(z.string().trim().min(1)).max(16).optional(),
}).strict()

export function extractErrorCodeFromText(errorText: string): string {
  const codeMatch = errorText.match(/"code"\s*:\s*"([A-Z0-9_]+)"/)
  if (codeMatch?.[1]) return codeMatch[1]
  if (/Validation failed/i.test(errorText)) return 'VALIDATION_FAILED'
  if (/does not exist/i.test(errorText)) return 'TOOL_NOT_FOUND'
  if (/HTTP_(\d{3})/.test(errorText)) return errorText.match(/HTTP_\d{3}/)?.[0] ?? 'HTTP_ERROR'
  if (/status"\s*:\s*(\d{3})/.test(errorText)) return `HTTP_${errorText.match(/status"\s*:\s*(\d{3})/)?.[1] ?? 'ERR'}`
  return 'TOOL_ERROR'
}

export function redactSensitiveDevText(text: string): string {
  return text
    .replaceAll(/\b(?:sk|pk)-[A-Za-z0-9._-]{8,}/g, '[REDACTED_CREDENTIAL]')
    .replaceAll(/(?:Bearer|token|api[_-]?key)[=:\s]+[A-Za-z0-9._-]{8,}/gi, '[REDACTED_CREDENTIAL]')
    .replaceAll(/cookie:\s*[^\n;]+/gi, 'cookie: [REDACTED]')
    .replaceAll(/authorization:\s*[^\n]+/gi, 'authorization: [REDACTED]')
}

export function slugifyDevReflectionCategory(category: string): string {
  return category.replaceAll(/[^a-z0-9-]/gi, '-').toLowerCase().slice(0, 32) || 'friction'
}

export function clampDevReflectionInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
}

export function formatDevReflectionMarkdown(
  reflection: AgentDevReflection,
  meta: { roleCode: string; sessionId: string },
): string {
  const safe = (s: string) => redactSensitiveDevText(s).trim()
  const lines = [
    `# 开发反思工单：${safe(reflection.title)}`,
    '',
    `- **ID**：\`${reflection.reflectionId}\``,
    `- **时间**：${reflection.createdAt}`,
    `- **来源**：${reflection.source === 'watchdog' ? '自动摩擦探针（Dev Watchdog）' : '助手主动自检（dev_reflect_friction）'}`,
    `- **分类**：\`${reflection.category}\``,
    `- **角色 / 会话**：\`${meta.roleCode}\` / \`${meta.sessionId}\``,
    `- **受影响工具**：${reflection.affectedTools.length > 0 ? reflection.affectedTools.map(t => `\`${t}\``).join('、') : '未指定'}`,
    '',
    '## 运行遥测',
    '',
    `- 本轮工具调用：${reflection.telemetry.turnToolCalls} 次`,
    `- 本轮失败次数：${reflection.telemetry.turnErrors} 次（高频错误码：\`${reflection.telemetry.topErrorCode ?? '无'}\`）`,
    `- 本轮审批弹窗：${reflection.telemetry.turnApprovals} 次`,
    `- 本轮耗时：${(reflection.telemetry.turnDurationMs / 1_000).toFixed(1)}s`,
    '',
    '## 现象摘要',
    '',
    safe(reflection.symptom),
    '',
    '## 根因判断',
    '',
    safe(reflection.rootCause),
    '',
    '## 建议优化方案',
    '',
    safe(reflection.suggestedFix),
    '',
  ]
  return `${lines.join('\n')}\n`
}
