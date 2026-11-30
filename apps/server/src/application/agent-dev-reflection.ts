import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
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

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../../../..')

export function isDevReflectionEnabled(override?: boolean): boolean {
  if (override !== undefined) return override
  const envFlag = process.env.CLINMESH_DEV_REFLECTION?.trim()
  if (envFlag === '0' || envFlag === 'false') return false
  if (envFlag === '1' || envFlag === 'true') return true
  return process.env.NODE_ENV !== 'production'
}

export function resolveDevReflectionDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) {
    return resolve(overrideDir)
  }
  return resolve(DEFAULT_REPO_ROOT, '.dev-reflections')
}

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

function slugifyCategory(category: string): string {
  return category.replaceAll(/[^a-z0-9-]/gi, '-').toLowerCase().slice(0, 32) || 'friction'
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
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

export async function persistDevReflectionToDisk(
  outputDir: string,
  reflection: AgentDevReflection,
  meta: { roleCode: string; sessionId: string },
): Promise<string> {
  const targetDir = resolve(outputDir)
  await mkdir(targetDir, { recursive: true })
  const datePrefix = reflection.createdAt.slice(0, 10)
  const shortId = reflection.reflectionId.replaceAll(/[^a-zA-Z0-9-]/g, '').slice(-10)
  const fileName = `${datePrefix}-${slugifyCategory(reflection.category)}-${shortId}.md`
  const fullPath = resolve(targetDir, fileName)
  const relToDir = relative(targetDir, fullPath)
  if (relToDir.startsWith('..') || isAbsolute(relToDir)) {
    throw new Error('Invalid dev reflection path.')
  }

  const markdown = formatDevReflectionMarkdown(reflection, meta)
  await writeFile(fullPath, markdown, 'utf8')

  const indexLine = JSON.stringify({
    reflectionId: reflection.reflectionId,
    createdAt: reflection.createdAt,
    source: reflection.source,
    category: reflection.category,
    title: redactSensitiveDevText(reflection.title),
    affectedTools: reflection.affectedTools,
    telemetry: reflection.telemetry,
    file: fileName,
  })
  await appendFile(resolve(targetDir, 'index.jsonl'), `${indexLine}\n`, 'utf8')

  const relToRepo = relative(DEFAULT_REPO_ROOT, fullPath).replaceAll('\\', '/')
  return relToRepo.startsWith('..') ? fileName : relToRepo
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
    return {
      turnToolCalls: st.toolCalls,
      turnErrors: st.errors,
      turnApprovals: st.approvals,
      turnDurationMs: Math.max(0, Date.now() - st.startedAtMs),
      topErrorCode: topCode,
    }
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

    st.errors += 1
    st.affectedTools.add(toolName)
    const code = extractErrorCodeFromText(errorText ?? '')
    st.errorCodeCounts.set(code, (st.errorCodeCounts.get(code) ?? 0) + 1)
    const key = `${toolName}:${code}`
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
      return `[DEV-WATCHDOG] 工具 ${toolName} 已连续 ${st.consecutiveErrorCount} 次触发 ${code}。请立即停止重复试探循环，向用户简要说明卡点${reflectInstruction}`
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
    st.affectedTools.add(operationId)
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
    const affectedTools = [...st.affectedTools].slice(0, 12)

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
      title,
      symptom,
      rootCause,
      suggestedFix,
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
      const affected = [
        ...new Set([
          ...(input.affectedTools ?? []),
          ...st.affectedTools,
        ]),
      ].slice(0, 12)

      const record: StoredDevReflection = {
        reflectionId: `refl-${randomUUID().slice(0, 12)}`,
        source: 'agent-tool',
        category: input.category,
        title: redactSensitiveDevText(input.title).slice(0, 140),
        symptom: redactSensitiveDevText(input.symptom).slice(0, 900),
        rootCause: redactSensitiveDevText(input.rootCause).slice(0, 1_100),
        suggestedFix: redactSensitiveDevText(input.suggestedFix).slice(0, 1_100),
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
