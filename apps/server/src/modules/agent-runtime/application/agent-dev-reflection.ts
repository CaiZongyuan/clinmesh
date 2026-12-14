import { randomUUID } from 'node:crypto'
import type {
  AgentDevReflection,
  AgentDevReflectionCategory,
  AgentDevReflectionSettings,
  AgentDevReflectionTelemetry,
  UpdateAgentDevReflectionSettingsRequest,
} from '@clinmesh/contracts/agent-sessions'
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import {
  ClinMeshDevReflectionConfigDoc,
  ClinMeshDevReflectionsDoc,
  DEFAULT_ALLOW_MODEL_SELF_REFLECTION,
  DEFAULT_CONSECUTIVE_ERROR_THRESHOLD,
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
  DEFAULT_MAX_REFLECTION_FILE_BYTES,
  DEFAULT_MAX_REFLECTION_FILES,
  DEFAULT_MAX_TURN_APPROVALS,
  DEFAULT_MAX_TURN_DURATION_SEC,
  DEFAULT_MAX_TURN_TOOL_CALLS,
  DEFAULT_MIN_TOOL_CALLS_FOR_SLOW_TRIGGER,
  DEV_REFLECTION_DISABLED_DIR_LABEL,
  DEV_REFLECTION_PUBLIC_DIR_LABEL,
  clampDevReflectionInt as clampInt,
  devReflectToolInputSchema,
  extractErrorCodeFromText,
  formatDevReflectionMarkdown,
  normalizeDevReflectionFlag as normalizeFlag,
  redactAffectedTools,
  redactDevReflection,
  redactSensitiveDevText,
  redactTelemetry,
  type DevReflectionConfig,
  type DevReflectionDiskWriteOptions,
  type DevReflectionDiskWritePolicyOptions,
  type StoredDevReflection,
  type StoredDevReflectionConfigDoc,
  type StoredDevReflectionsDoc,
} from '../domain/agent-dev-reflection-rules.ts'
import {
  isDevReflectionDiskWriteAllowed,
  persistDevReflectionToDisk,
  resolveDevReflectionDir,
} from '../infra/dev-reflection-fs.ts'

export {
  ClinMeshDevReflectionConfigDoc,
  ClinMeshDevReflectionsDoc,
  DEFAULT_ALLOW_MODEL_SELF_REFLECTION,
  DEFAULT_CONSECUTIVE_ERROR_THRESHOLD,
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
  DEFAULT_MAX_REFLECTION_FILE_BYTES,
  DEFAULT_MAX_REFLECTION_FILES,
  DEFAULT_MAX_TURN_APPROVALS,
  DEFAULT_MAX_TURN_DURATION_SEC,
  DEFAULT_MAX_TURN_TOOL_CALLS,
  DEFAULT_MIN_TOOL_CALLS_FOR_SLOW_TRIGGER,
  extractErrorCodeFromText,
  formatDevReflectionMarkdown,
  isDevReflectionDiskWriteAllowed,
  persistDevReflectionToDisk,
  redactDevReflection,
  redactSensitiveDevText,
  resolveDevReflectionDir,
  type DevReflectionConfig,
  type DevReflectionDiskWriteOptions,
  type DevReflectionDiskWritePolicyOptions,
  type StoredDevReflection,
  type StoredDevReflectionConfigDoc,
  type StoredDevReflectionsDoc,
}

interface TurnFrictionState {
  startedAtMs: number
  parkedStartedAtMs: number | null
  accumulatedParkedMs: number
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

export function isDevReflectionEnabled(override?: boolean): boolean {
  if (override !== undefined) return override
  const envFlag = normalizeFlag(process.env.CLINMESH_DEV_REFLECTION)
  if (envFlag === '0' || envFlag === 'false') return false
  if (envFlag === '1' || envFlag === 'true') return true
  return normalizeFlag(process.env.NODE_ENV) !== 'production'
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
  recordApprovalResumed: (conversationId: number) => void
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
        parkedStartedAtMs: null,
        accumulatedParkedMs: 0,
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
    const nowMs = Date.now()
    const activeParkedMs = st.parkedStartedAtMs === null ? 0 : Math.max(0, nowMs - st.parkedStartedAtMs)
    const activeDurationMs = Math.max(0, nowMs - st.startedAtMs - st.accumulatedParkedMs - activeParkedMs)
    return redactTelemetry({
      turnToolCalls: st.toolCalls,
      turnErrors: st.errors,
      turnApprovals: st.approvals,
      turnDurationMs: activeDurationMs,
      topErrorCode: topCode,
    })
  }

  const startTurn = (conversationId: number): void => {
    if (!currentSettings.enabled) return
    stateByConversation.set(conversationId, {
      startedAtMs: Date.now(),
      parkedStartedAtMs: null,
      accumulatedParkedMs: 0,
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
    if (st.parkedStartedAtMs === null) {
      st.parkedStartedAtMs = Date.now()
    }
  }

  const recordApprovalResumed = (conversationId: number): void => {
    if (!currentSettings.enabled) return
    const st = stateByConversation.get(conversationId)
    if (st === undefined || st.parkedStartedAtMs === null) return
    st.accumulatedParkedMs += Math.max(0, Date.now() - st.parkedStartedAtMs)
    st.parkedStartedAtMs = null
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
    recordApprovalResumed,
    getTelemetry,
    buildFallbackWatchdogReflection,
    clearConversation: (conversationId: number) => {
      stateByConversation.delete(conversationId)
      lastWatchdogAtByConversation.delete(conversationId)
    },
  }
}
