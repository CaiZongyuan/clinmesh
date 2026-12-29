import { createHmac, randomBytes } from 'node:crypto'
import {
  CAPABILITY_PORT_KEYS,
  NARROW_PORT_CATALOG,
  type CapabilityPortKey,
  type NarrowPortReliabilityCategory,
} from '@clinmesh/contracts/narrow-ports'
import type { Attributes, AttributeValue } from '@opentelemetry/api'

/**
 * OpenTelemetry span 属性名、span 名称与 Pino 结构化日志字段的唯一集中常量模块。
 *
 * 将外部语义约定演进（尤其仍处于开发阶段的 GenAI 语义约定）隔离在单层常量后，
 * 并通过强白名单约束仅允许记录引用编号、状态码、延迟、计数与低基数运维元数据。
 *
 * 严禁记录病历正文、提示词、模型输出、死信原文与任何凭据密钥。
 */
export const TELEMETRY_ATTRIBUTES = {
  // HTTP server boundary
  httpMethod: 'http.request.method',
  httpRoute: 'http.route',
  httpStatusCode: 'http.response.status_code',
  correlationId: 'clinmesh.correlation.id',
  requestOutcome: 'clinmesh.request.outcome',

  // CommandExecutor
  commandOperation: 'clinmesh.command.operation',
  commandOutcome: 'clinmesh.command.outcome',
  commandReplay: 'clinmesh.command.replay',
  commandEffectCount: 'clinmesh.command.effect_count',
  commandWarningCount: 'clinmesh.command.warning_count',
  commandRequestId: 'clinmesh.command.request_id',
  commandAuditId: 'clinmesh.command.audit_id',
  commandIdempotencyScope: 'clinmesh.command.idempotency_scope',
  actorKind: 'clinmesh.actor.kind',
  actorRole: 'clinmesh.actor.role',
  workspaceId: 'clinmesh.workspace.id',
  workspaceEpoch: 'clinmesh.workspace.epoch',
  worldMode: 'clinmesh.world.mode',

  // SqliteUnitOfWork / SQLite
  dbSystem: 'db.system.name',
  dbTransactionMode: 'clinmesh.db.transaction.mode',
  dbTransactionOutcome: 'clinmesh.db.transaction.outcome',
  dbTransactionNested: 'clinmesh.db.transaction.nested',
  dbTransactionDurationMs: 'clinmesh.db.transaction.duration_ms',
  dbSqliteCode: 'clinmesh.db.sqlite_code',

  // OutboxDispatcher
  outboxKind: 'clinmesh.outbox.kind',
  outboxEventId: 'clinmesh.outbox.event_id',
  outboxAttempt: 'clinmesh.outbox.attempt',
  outboxStatus: 'clinmesh.outbox.status',

  // 11 hospital integration narrow ports
  portKey: 'clinmesh.port.key',
  portProvider: 'clinmesh.port.provider',
  portReliability: 'clinmesh.port.reliability',
  portAccessLevel: 'clinmesh.port.access_level',
  portOperation: 'clinmesh.port.operation',
  portStatus: 'clinmesh.port.status',
  portResultCount: 'clinmesh.port.result_count',
  portDurationMs: 'clinmesh.port.duration_ms',

  // Kernel inbound reliability pipeline (cursor / backfill / heartbeat / dead-letter)
  inboundPortKey: 'clinmesh.inbound.port_key',
  inboundSourceSystem: 'clinmesh.inbound.source_system',
  inboundStage: 'clinmesh.inbound.stage',
  inboundMessageId: 'clinmesh.inbound.message_id',
  inboundSequence: 'clinmesh.inbound.sequence',
  inboundDeadLetterId: 'clinmesh.inbound.dead_letter_id',
  inboundPayloadSha256: 'clinmesh.inbound.payload_sha256',
  inboundFailureKind: 'clinmesh.inbound.failure_kind',
  inboundOutcome: 'clinmesh.inbound.outcome',
  inboundItemCount: 'clinmesh.inbound.item_count',

  // Agent Runtime / OpenTelemetry GenAI semantic conventions (reference IDs & counters only; zero prompts/outputs)
  genAiOperationName: 'gen_ai.operation.name',
  genAiProviderName: 'gen_ai.provider.name',
  genAiRequestModel: 'gen_ai.request.model',
  genAiResponseModel: 'gen_ai.response.model',
  genAiResponseFinishReason: 'gen_ai.response.finish_reason',
  genAiUsageInputTokens: 'gen_ai.usage.input_tokens',
  genAiUsageOutputTokens: 'gen_ai.usage.output_tokens',
  genAiToolName: 'gen_ai.tool.name',
  genAiConversationId: 'gen_ai.conversation.id',
  agentSessionKind: 'clinmesh.agent.session_kind',
  agentModelUsageAttemptId: 'clinmesh.agent.model_usage_attempt_id',
  agentHisOperationId: 'clinmesh.agent.his_operation_id',
  agentToolOutcome: 'clinmesh.agent.tool_outcome',
  agentApprovalOutcome: 'clinmesh.agent.approval_outcome',
  agentTtftMs: 'clinmesh.agent.ttft_ms',

  // Clinical Changeset signing & recovery pipeline (IDs, group kind, outcome, counts & timing only; zero clinical content or PII)
  changesetId: 'clinmesh.changeset.id',
  changesetRunId: 'clinmesh.changeset.run_id',
  changesetStage: 'clinmesh.changeset.stage',
  changesetSubjectKind: 'clinmesh.changeset.subject_kind',
  changesetGroupId: 'clinmesh.changeset.group_id',
  changesetGroupKind: 'clinmesh.changeset.group_kind',
  changesetExecutionBinding: 'clinmesh.changeset.execution_binding',
  changesetRecoverAction: 'clinmesh.changeset.recover_action',
  changesetOutcome: 'clinmesh.changeset.outcome',
  changesetGroupCount: 'clinmesh.changeset.group_count',
  changesetDegraded: 'clinmesh.changeset.degraded',

  // Error classification & timing (code/class only, never raw error messages or stacks)
  errorType: 'error.type',
  errorCode: 'clinmesh.error.code',
  durationMs: 'clinmesh.duration_ms',
} as const

export type TelemetryAttributeKey = typeof TELEMETRY_ATTRIBUTES[keyof typeof TELEMETRY_ATTRIBUTES]

export const ALLOWLISTED_SPAN_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set<string>(
  Object.values(TELEMETRY_ATTRIBUTES),
)

export const TELEMETRY_SPAN_NAMES = {
  httpRequest: 'http.server.request',
  commandExecute: 'clinmesh.command.execute',
  sqliteTransaction: 'clinmesh.sqlite.transaction',
  outboxDispatch: 'clinmesh.outbox.dispatch',
  narrowPortCall: 'clinmesh.narrow_port.call',
  inboundPipeline: 'clinmesh.inbound.pipeline',
  agentInvoke: 'clinmesh.agent.invoke',
  agentInference: 'clinmesh.agent.inference',
  agentTool: 'clinmesh.agent.tool',
  changesetPreview: 'clinmesh.changeset.preview',
  changesetFreeze: 'clinmesh.changeset.freeze',
  changesetGroupExecute: 'clinmesh.changeset.group.execute',
  changesetRecover: 'clinmesh.changeset.recover',
} as const

export type TelemetrySpanName = typeof TELEMETRY_SPAN_NAMES[keyof typeof TELEMETRY_SPAN_NAMES]

export const TELEMETRY_LOG_EVENTS = {
  httpRequestCompleted: 'http.request.completed',
  httpRequestFailed: 'http.request.failed',
  commandExecuted: 'command.executed',
  commandFailed: 'command.failed',
  sqliteTransactionCompleted: 'sqlite.transaction.completed',
  sqliteTransactionFailed: 'sqlite.transaction.failed',
  outboxDispatched: 'outbox.dispatched',
  narrowPortCalled: 'narrow_port.called',
  narrowPortFailed: 'narrow_port.failed',
  inboundStageCompleted: 'inbound.stage.completed',
  inboundStageFailed: 'inbound.stage.failed',
  agentInvoked: 'agent.invoked',
  agentInferenceCompleted: 'agent.inference.completed',
  agentInferenceFailed: 'agent.inference.failed',
  agentToolCompleted: 'agent.tool.completed',
  agentToolFailed: 'agent.tool.failed',
  changesetPreviewCompleted: 'changeset.preview.completed',
  changesetPreviewFailed: 'changeset.preview.failed',
  changesetFreezeCompleted: 'changeset.freeze.completed',
  changesetFreezeFailed: 'changeset.freeze.failed',
  changesetGroupExecuted: 'changeset.group.executed',
  changesetGroupFailed: 'changeset.group.failed',
  changesetRecoverCompleted: 'changeset.recover.completed',
  changesetRecoverFailed: 'changeset.recover.failed',
  runtimeError: 'runtime.error',
} as const

export type TelemetryLogEvent = typeof TELEMETRY_LOG_EVENTS[keyof typeof TELEMETRY_LOG_EVENTS]

/**
 * Pino 结构化日志允许输出的严格字段白名单。
 * 仅包含 Pino 帧字段（`level`、`time`、`pid`、`hostname`、`msg`、`service`）、
 * 链路关联字段与白名单运维引用字段。
 */
export const ALLOWLISTED_LOG_FIELDS: ReadonlySet<string> = new Set<string>([
  // Pino standard framing
  'level',
  'time',
  'pid',
  'hostname',
  'msg',
  'service',

  // Trace & request correlation
  'trace_id',
  'span_id',
  'correlationId',
  'event',
  'scope',

  // HTTP
  'method',
  'route',
  'statusCode',
  'durationMs',

  // Command & SQLite & Outbox
  'operation',
  'outcome',
  'replay',
  'requestId',
  'auditId',
  'effectCount',
  'warningCount',
  'idempotencyScope',
  'actorKind',
  'roleCode',
  'workspaceId',
  'epoch',
  'worldMode',
  'txMode',
  'txNested',
  'sqliteCode',
  'outboxKind',
  'outboxEventId',
  'outboxAttempt',
  'outboxStatus',

  // Narrow ports
  'portKey',
  'portProvider',
  'portReliability',
  'portAccessLevel',
  'portOperation',
  'portStatus',
  'portResultCount',

  // Kernel inbound pipeline
  'inboundStage',
  'sourceSystem',
  'messageId',
  'sequence',
  'deadLetterId',
  'payloadSha256',
  'failureKind',
  'itemCount',

  // Agent runtime / GenAI (IDs, model/provider, tokens, counts only)
  'genAiOperation',
  'sessionId',
  'sessionKind',
  'modelUsageAttemptId',
  'provider',
  'model',
  'responseModel',
  'finishReason',
  'inputTokens',
  'outputTokens',
  'ttftMs',
  'toolName',
  'hisOperationId',
  'approvalOutcome',

  // Clinical Changeset signing & recovery pipeline (IDs, group kind, outcome, counts & timing only)
  'changesetId',
  'changesetRunId',
  'changesetStage',
  'subjectKind',
  'groupId',
  'groupKind',
  'executionBinding',
  'recoverAction',
  'groupCount',
  'degraded',

  // Safe error classification (code/class name only)
  'errorType',
  'errorCode',
])

export type { NarrowPortReliabilityCategory }

export const NARROW_PORT_RELIABILITY: Readonly<Record<CapabilityPortKey, NarrowPortReliabilityCategory>> = Object.freeze(
  Object.fromEntries(
    CAPABILITY_PORT_KEYS.map(portKey => [portKey, NARROW_PORT_CATALOG[portKey].reliabilityCategory]),
  ) as Record<CapabilityPortKey, NarrowPortReliabilityCategory>,
)

const MAX_ATTRIBUTE_STRING_LENGTH = 160
const SAFE_ERROR_NAME_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}Error$/
const SAFE_ERROR_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_.-]{0,79}$/
const SECRET_LIKE_PATTERN = /(?:(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}|\bsk-[A-Za-z0-9_-]{8,}|\bAIza[0-9A-Za-z_-]{16,}|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}|\bcma_[a-f0-9]{20,}|\bcmact_[a-f0-9]{20,})/i
const CONTROL_CHAR_PATTERN = /\p{Cc}/gu
export const TELEMETRY_MESSAGE_FINGERPRINT_PATTERN = /^msgfp:[0-9a-f]{16}$/
const PROCESS_TELEMETRY_PSEUDONYM_KEY = randomBytes(32)

/**
 * 将外部院方消息标识（可能含开单号、报告号或患者可识别编号）假名化为定长带密钥指纹 `msgfp:<16-hex>`。
 * 若输入已是合法 `msgfp:<16-hex>` 指纹则原样透传，保证同实例内跨 span 与日志可关联且绝不泄露原始外部业务标识。
 */
export function pseudonymizeTelemetryIdentifier(
  raw: string,
  key: Buffer | string = PROCESS_TELEMETRY_PSEUDONYM_KEY,
): string | undefined {
  const cleaned = raw.replace(CONTROL_CHAR_PATTERN, ' ').trim()
  if (cleaned.length === 0) return undefined
  if (TELEMETRY_MESSAGE_FINGERPRINT_PATTERN.test(cleaned)) {
    return cleaned
  }
  const digest = createHmac('sha256', key).update(cleaned).digest('hex').slice(0, 16)
  return `msgfp:${digest}`
}

const SAFE_BUILTIN_ERROR_NAMES = new Set([
  '$ZodError',
  'AggregateError',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
])

/**
 * 提取安全的非敏感错误类名；绝不读取 `error.message` 或 `error.stack`，
 * 并防御会抛错或产生副作用的异常 getter。
 */
export function safeTelemetryErrorType(error: unknown): string {
  let name: unknown
  try {
    if (!(error instanceof Error)) return 'UnknownError'
    name = error.name
  } catch {
    return 'UnknownError'
  }
  if (typeof name !== 'string') return 'UnknownError'
  if (SAFE_BUILTIN_ERROR_NAMES.has(name) || SAFE_ERROR_NAME_PATTERN.test(name)) {
    return name
  }
  return 'UnknownError'
}

/**
 * 提取安全的机器可读错误码（大写标识符），绝不暴露自由文本错误消息。
 */
export function safeTelemetryErrorCode(error: unknown): string | undefined {
  let code: unknown
  try {
    if (!(error instanceof Error)) return undefined
    code = (error as { code?: unknown }).code
  } catch {
    return undefined
  }
  if (typeof code === 'string' && SAFE_ERROR_CODE_PATTERN.test(code)) {
    return code
  }
  return undefined
}

function sanitizePrimitiveString(value: string): string | undefined {
  const cleaned = value.replace(CONTROL_CHAR_PATTERN, ' ').trim()
  if (cleaned.length === 0) return undefined
  if (SECRET_LIKE_PATTERN.test(cleaned)) return '[REDACTED]'
  return cleaned.length > MAX_ATTRIBUTE_STRING_LENGTH
    ? cleaned.slice(0, MAX_ATTRIBUTE_STRING_LENGTH)
    : cleaned
}

function sanitizeTelemetryValue(key: string, raw: unknown): AttributeValue | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined
  }
  if (typeof raw === 'string') {
    if (key === TELEMETRY_ATTRIBUTES.errorCode || key === 'errorCode') {
      return SAFE_ERROR_CODE_PATTERN.test(raw) ? raw : undefined
    }
    if (key === TELEMETRY_ATTRIBUTES.errorType || key === 'errorType') {
      return SAFE_BUILTIN_ERROR_NAMES.has(raw) || SAFE_ERROR_NAME_PATTERN.test(raw)
        ? raw
        : 'UnknownError'
    }
    if (key === TELEMETRY_ATTRIBUTES.inboundMessageId || key === 'messageId') {
      return pseudonymizeTelemetryIdentifier(raw)
    }
    return sanitizePrimitiveString(raw)
  }
  return undefined
}

/**
 * 将任意属性映射严格裁剪为白名单 OpenTelemetry span 属性与净化后的标量值；
 * 非白名单键与嵌套对象一律丢弃。
 */
export function filterAllowlistedSpanAttributes(
  raw: Readonly<Record<string, unknown>>,
): Attributes {
  const filtered: Attributes = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWLISTED_SPAN_ATTRIBUTE_KEYS.has(key)) continue
    const sanitized = sanitizeTelemetryValue(key, value)
    if (sanitized !== undefined) {
      filtered[key] = sanitized
    }
  }
  return filtered
}

/**
 * 将结构化日志字段严格裁剪为白名单 Pino 日志键与净化后的标量值；
 * 非白名单键与嵌套对象一律丢弃。
 */
export function filterAllowlistedLogFields(
  raw: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
  const filtered: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWLISTED_LOG_FIELDS.has(key)) continue
    if (key === 'level' || key === 'time' || key === 'pid' || key === 'hostname' || key === 'msg' || key === 'service') {
      continue
    }
    const sanitized = sanitizeTelemetryValue(key, value)
    if (typeof sanitized === 'string' || typeof sanitized === 'number' || typeof sanitized === 'boolean') {
      filtered[key] = sanitized
    }
  }
  return filtered
}
