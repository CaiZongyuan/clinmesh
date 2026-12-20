import { randomBytes } from 'node:crypto'
import {
  SpanKind,
  SpanStatusCode,
  context as otelContext,
  trace,
  type Span,
  type Tracer,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace'
import { pino, stdTimeFunctions, type DestinationStream, type Logger } from 'pino'
import type { CapabilityAccessLevel, CapabilityPortKey, CapabilityProvider, WorldMode } from './runtime-assembly.ts'
import {
  NARROW_PORT_RELIABILITY,
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_LOG_EVENTS,
  TELEMETRY_SPAN_NAMES,
  filterAllowlistedLogFields,
  filterAllowlistedSpanAttributes,
  pseudonymizeTelemetryIdentifier,
  safeTelemetryErrorCode,
  safeTelemetryErrorType,
  type NarrowPortReliabilityCategory,
  type TelemetryLogEvent,
} from './telemetry-attributes.ts'
import {
  ClinMeshMetricsRegistry,
  type RuntimeHealthMetricsCollector,
} from './telemetry-metrics.ts'

export type TelemetryLogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'silent'

export interface TelemetryOtlpConfig {
  /** OTLP 导出默认严格关闭，仅在显式配置开启时启用。 */
  readonly enabled: boolean
  readonly endpoint?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly timeoutMs?: number | undefined
}

export interface ClinMeshTelemetryOptions {
  readonly serviceName?: string | undefined
  readonly serviceVersion?: string | undefined
  readonly worldMode?: WorldMode | undefined
  readonly otlp?: TelemetryOtlpConfig | undefined
  readonly logLevel?: TelemetryLogLevel | undefined
  readonly logDestination?: DestinationStream | undefined
  readonly spanExporters?: readonly SpanExporter[] | undefined
  readonly useSimpleSpanProcessor?: boolean | undefined
  /** 可选外部标识假名化密钥；缺省时按运行实例生成 32 字节随机密钥，确保外部院方编号绝不进入跨度与日志。 */
  readonly pseudonymizationKey?: Buffer | string | undefined
}

export interface HttpSpanInput {
  readonly method: string
  readonly route: string
  readonly correlationId: string
}

export interface HttpSpanResult {
  readonly route?: string | undefined
  readonly statusCode: number
  readonly error?: unknown
}

export interface CommandSpanInput {
  readonly operation: string
  readonly actorKind: string
  readonly roleCode: string
  readonly workspaceId: string
  readonly epoch: string
  readonly idempotencyScope: 'epoch' | 'workspace'
}

export interface CommandSpanOutcome {
  readonly outcome: 'committed' | 'replayed' | 'failed'
  readonly replay: boolean
  readonly requestId?: string | undefined
  readonly auditId?: string | undefined
  readonly effectCount?: number | undefined
  readonly warningCount?: number | undefined
}

export interface SqliteTransactionSpanInput {
  readonly mode: 'immediate' | 'savepoint'
  readonly nested: boolean
}

export interface OutboxSpanInput {
  readonly kind: string
  readonly eventId: string
  readonly attempt: number
  readonly correlationId: string
  readonly workspaceId: string
  readonly epoch: string
}

export interface NarrowPortSpanInput {
  readonly portKey: CapabilityPortKey
  readonly provider: CapabilityProvider
  readonly operation: string
  readonly reliability?: NarrowPortReliabilityCategory | undefined
  readonly accessLevel?: CapabilityAccessLevel | undefined
}

export interface NarrowPortSpanResultMeta {
  readonly status: string
  readonly resultCount?: number | undefined
}

export type InboundPipelineStage =
  | 'ingest'
  | 'backfill'
  | 'heartbeat'
  | 'dead_letter_enqueue'
  | 'dead_letter_retry'
  | 'dead_letter_discard'
  | 'dead_letter_sweep'

export interface InboundPipelineSpanInput {
  readonly portKey: CapabilityPortKey | 'all'
  readonly sourceSystem: string
  readonly stage: InboundPipelineStage
  readonly messageId?: string | undefined
  readonly sequence?: number | undefined
  readonly deadLetterId?: string | undefined
  readonly payloadSha256?: string | undefined
  readonly failureKind?: string | undefined
  readonly workspaceId?: string | undefined
  readonly epoch?: string | undefined
}

export interface InboundPipelineSpanResultMeta {
  readonly outcome: string
  readonly itemCount?: number | undefined
  readonly deadLetterId?: string | undefined
  readonly failureKind?: string | undefined
}

export interface AgentInvokeSpanInput {
  readonly operation: 'invoke_agent' | 'compaction'
  readonly sessionId: string
  readonly sessionKind?: string | undefined
  readonly provider: string
  readonly model: string
  readonly workspaceId: string
  readonly epoch: string
}

export interface AgentInferenceSpanInput {
  readonly provider: string
  readonly requestModel: string
  readonly sessionId?: string | undefined
  readonly modelUsageAttemptId?: string | undefined
  readonly workspaceId?: string | undefined
  readonly epoch?: string | undefined
}

export interface AgentInferenceSpanFinish {
  readonly outcome: 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  readonly responseModel?: string | undefined
  readonly finishReason?: string | undefined
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly ttftMs?: number | undefined
  readonly error?: unknown
}

export interface AgentToolSpanInput {
  readonly toolName: string
  readonly conversationId?: string | undefined
  readonly hisOperationId?: string | undefined
}

export type ChangesetTelemetryStage =
  | 'preview'
  | 'freeze'
  | 'group_execute'
  | 'recover'
  | 'startup_recover'

export interface ChangesetSpanInput {
  readonly stage: ChangesetTelemetryStage
  readonly changesetId?: string | undefined
  readonly runId?: string | undefined
  readonly subjectKind?: string | undefined
  readonly groupId?: string | undefined
  readonly groupKind?: string | undefined
  readonly executionBinding?: string | undefined
  readonly recoverAction?: string | undefined
  readonly groupCount?: number | undefined
  readonly workspaceId?: string | undefined
  readonly epoch?: string | undefined
}

export interface ChangesetSpanResultMeta {
  readonly outcome: string
  readonly changesetId?: string | undefined
  readonly runId?: string | undefined
  readonly groupId?: string | undefined
  readonly groupKind?: string | undefined
  readonly executionBinding?: string | undefined
  readonly groupCount?: number | undefined
  readonly degraded?: boolean | undefined
}

export interface AgentInferenceSpanHandle {
  finish(result: AgentInferenceSpanFinish): void
}

let contextManagerInitialized = false

function ensureAsyncContextManager(): void {
  if (contextManagerInitialized) return
  contextManagerInitialized = true
  const manager = new AsyncLocalStorageContextManager()
  manager.enable()
  otelContext.setGlobalContextManager(manager)
}

function isSqliteBusyError(error: unknown): boolean {
  return safeTelemetryErrorCode(error)?.startsWith('SQLITE_BUSY') === true
}

function activeTraceCorrelation(): { readonly trace_id?: string; readonly span_id?: string } {
  const spanContext = trace.getActiveSpan()?.spanContext()
  if (spanContext === undefined || !trace.isSpanContextValid(spanContext)) {
    return {}
  }
  return {
    trace_id: spanContext.traceId,
    span_id: spanContext.spanId,
  }
}

function applyAllowlistedAttributes(span: Span, raw: Readonly<Record<string, unknown>>): void {
  const safe = filterAllowlistedSpanAttributes(raw)
  for (const [key, value] of Object.entries(safe)) {
    if (value !== undefined) {
      span.setAttribute(key, value)
    }
  }
}

function recordSafeErrorOnSpan(span: Span, error: unknown): { readonly errorType: string; readonly errorCode: string | undefined } {
  const errorType = safeTelemetryErrorType(error)
  const errorCode = safeTelemetryErrorCode(error)
  // 严禁调用 span.recordException(error)：OTel 默认行为会把可能含临床正文或密钥的 error.message/stack 写入 span event。
  span.setStatus({ code: SpanStatusCode.ERROR })
  applyAllowlistedAttributes(span, {
    [TELEMETRY_ATTRIBUTES.errorType]: errorType,
    ...(errorCode === undefined ? {} : { [TELEMETRY_ATTRIBUTES.errorCode]: errorCode }),
  })
  return { errorType, errorCode }
}

const PINO_REDACT_PATHS = [
  'activationCode',
  'apiKey',
  'authorization',
  'cookie',
  'password',
  'secret',
  'token',
  'prompt',
  'clinicalNote',
  'rawPayload',
  '*.activationCode',
  '*.apiKey',
  '*.authorization',
  '*.cookie',
  '*.password',
  '*.secret',
  '*.token',
]

export class ClinMeshTelemetry {
  readonly serviceName: string
  readonly worldMode: WorldMode
  readonly otlpEnabled: boolean
  readonly otlpEndpoint: string | undefined
  readonly metrics: ClinMeshMetricsRegistry
  readonly #provider: TracerProvider
  readonly #tracer: Tracer
  readonly #logger: Logger
  readonly #pseudonymizationKey: Buffer | string
  #closed = false

  constructor(options: ClinMeshTelemetryOptions = {}) {
    ensureAsyncContextManager()
    this.serviceName = options.serviceName ?? 'clinmesh-server'
    this.worldMode = options.worldMode ?? 'sandbox'
    this.otlpEnabled = options.otlp?.enabled === true
    this.otlpEndpoint = this.otlpEnabled
      ? (options.otlp?.endpoint ?? 'http://127.0.0.1:4318/v1/traces')
      : undefined
    this.metrics = new ClinMeshMetricsRegistry()
    this.#pseudonymizationKey = options.pseudonymizationKey ?? randomBytes(32)

    const processors: SpanProcessor[] = []
    for (const exporter of options.spanExporters ?? []) {
      processors.push(
        options.useSimpleSpanProcessor === false
          ? new BatchSpanProcessor({ exporter })
          : new SimpleSpanProcessor({ exporter }),
      )
    }
    if (this.otlpEnabled && this.otlpEndpoint !== undefined) {
      const otlpExporter = new OTLPTraceExporter({
        url: this.otlpEndpoint,
        ...(options.otlp?.headers === undefined ? {} : { headers: { ...options.otlp.headers } }),
        ...(options.otlp?.timeoutMs === undefined ? {} : { timeoutMillis: options.otlp.timeoutMs }),
      })
      processors.push(new BatchSpanProcessor({ exporter: otlpExporter }))
    }

    const resource = resourceFromAttributes({
      'service.name': this.serviceName,
      'service.version': options.serviceVersion ?? '0.0.0',
      [TELEMETRY_ATTRIBUTES.worldMode]: this.worldMode,
    })

    this.#provider = new TracerProvider({
      resource,
      ...(processors.length > 0 ? { spanProcessors: processors } : {}),
    })
    this.#tracer = this.#provider.getTracer(this.serviceName, options.serviceVersion ?? '0.0.0')

    const level: TelemetryLogLevel = options.logLevel
      ?? (options.logDestination !== undefined ? 'info' : 'silent')
    const pinoOptions = {
      level,
      base: { service: this.serviceName },
      timestamp: stdTimeFunctions.isoTime,
      redact: {
        paths: PINO_REDACT_PATHS,
        remove: true,
      },
    }
    this.#logger = options.logDestination === undefined
      ? pino(pinoOptions)
      : pino(pinoOptions, options.logDestination)
  }

  setRuntimeMetricsCollector(collector: RuntimeHealthMetricsCollector | undefined): void {
    this.metrics.setRuntimeCollector(collector)
  }

  get tracer(): Tracer {
    return this.#tracer
  }

  #pseudonymizeInboundMessageId(raw: string | undefined): string | undefined {
    if (raw === undefined) return undefined
    return pseudonymizeTelemetryIdentifier(raw, this.#pseudonymizationKey)
  }

  /**
   * 写入结构化 Pino 日志：字段经 `ALLOWLISTED_LOG_FIELDS` 强白名单过滤，
   * 并自动关联当前活跃 OTel span 的 `trace_id` 与 `span_id`。
   */
  log(
    level: 'info' | 'warn' | 'error' | 'debug',
    event: TelemetryLogEvent,
    fields: Readonly<Record<string, unknown>> = {},
  ): void {
    const normalizedFields: Record<string, unknown> = {
      ...activeTraceCorrelation(),
      event,
      worldMode: this.worldMode,
      ...fields,
    }
    if (typeof normalizedFields.messageId === 'string') {
      normalizedFields.messageId = this.#pseudonymizeInboundMessageId(normalizedFields.messageId)
    }
    const safeFields = filterAllowlistedLogFields(normalizedFields)
    this.#logger[level](safeFields, event)
  }

  async runHttpSpan<T>(
    input: HttpSpanInput,
    fn: (setResult: (result: HttpSpanResult) => void) => Promise<T>,
  ): Promise<T> {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.httpRequest, {
      kind: SpanKind.SERVER,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.httpMethod]: input.method.toUpperCase(),
        [TELEMETRY_ATTRIBUTES.httpRoute]: input.route,
        [TELEMETRY_ATTRIBUTES.correlationId]: input.correlationId,
        [TELEMETRY_ATTRIBUTES.worldMode]: this.worldMode,
      }),
    })
    let resolvedRoute = input.route
    let statusCode = 200
    let observedError: unknown
    const setResult = (result: HttpSpanResult): void => {
      if (result.route !== undefined) resolvedRoute = result.route
      statusCode = result.statusCode
      if (result.error !== undefined) observedError = result.error
    }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, async () => {
      try {
        const result = await fn(setResult)
        const durationMs = Math.max(0, performance.now() - startedAt)
        const outcome = statusCode >= 500 ? 'server_error' : statusCode >= 400 ? 'client_error' : 'ok'
        let errorType: string | undefined
        let errorCode: string | undefined
        if (observedError !== undefined && statusCode >= 500) {
          const safeErr = recordSafeErrorOnSpan(span, observedError)
          errorType = safeErr.errorType
          errorCode = safeErr.errorCode
        } else if (statusCode >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR })
        }
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.httpRoute]: resolvedRoute,
          [TELEMETRY_ATTRIBUTES.httpStatusCode]: statusCode,
          [TELEMETRY_ATTRIBUTES.requestOutcome]: outcome,
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordHttpRequest({
          method: input.method,
          route: resolvedRoute,
          statusCode,
          durationMs,
        })
        this.log(
          statusCode >= 500 ? 'error' : 'info',
          statusCode >= 500 ? TELEMETRY_LOG_EVENTS.httpRequestFailed : TELEMETRY_LOG_EVENTS.httpRequestCompleted,
          {
            correlationId: input.correlationId,
            method: input.method.toUpperCase(),
            route: resolvedRoute,
            statusCode,
            outcome,
            durationMs: Math.round(durationMs * 100) / 100,
            ...(errorType === undefined ? {} : { errorType }),
            ...(errorCode === undefined ? {} : { errorCode }),
          },
        )
        return result
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt)
        const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.httpRoute]: resolvedRoute,
          [TELEMETRY_ATTRIBUTES.httpStatusCode]: 500,
          [TELEMETRY_ATTRIBUTES.requestOutcome]: 'server_error',
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordHttpRequest({
          method: input.method,
          route: resolvedRoute,
          statusCode: 500,
          durationMs,
        })
        this.log('error', TELEMETRY_LOG_EVENTS.httpRequestFailed, {
          correlationId: input.correlationId,
          method: input.method.toUpperCase(),
          route: resolvedRoute,
          statusCode: 500,
          outcome: 'server_error',
          durationMs: Math.round(durationMs * 100) / 100,
          errorType,
          ...(errorCode === undefined ? {} : { errorCode }),
        })
        throw error
      } finally {
        span.end()
      }
    })
  }

  runCommandSpan<T>(
    input: CommandSpanInput,
    fn: (recordOutcome: (outcome: CommandSpanOutcome) => void) => T,
  ): T {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.commandExecute, {
      kind: SpanKind.INTERNAL,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.commandOperation]: input.operation,
        [TELEMETRY_ATTRIBUTES.commandIdempotencyScope]: input.idempotencyScope,
        [TELEMETRY_ATTRIBUTES.actorKind]: input.actorKind,
        [TELEMETRY_ATTRIBUTES.actorRole]: input.roleCode,
        [TELEMETRY_ATTRIBUTES.workspaceId]: input.workspaceId,
        [TELEMETRY_ATTRIBUTES.workspaceEpoch]: input.epoch,
        [TELEMETRY_ATTRIBUTES.worldMode]: this.worldMode,
      }),
    })
    let recorded: CommandSpanOutcome = { outcome: 'committed', replay: false }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, () => {
      try {
        const result = fn((outcome) => {
          recorded = outcome
        })
        const durationMs = Math.max(0, performance.now() - startedAt)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.commandOutcome]: recorded.outcome,
          [TELEMETRY_ATTRIBUTES.commandReplay]: recorded.replay,
          ...(recorded.requestId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.commandRequestId]: recorded.requestId }),
          ...(recorded.auditId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.commandAuditId]: recorded.auditId }),
          ...(recorded.effectCount === undefined ? {} : { [TELEMETRY_ATTRIBUTES.commandEffectCount]: recorded.effectCount }),
          ...(recorded.warningCount === undefined ? {} : { [TELEMETRY_ATTRIBUTES.commandWarningCount]: recorded.warningCount }),
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordCommandExecution({
          operation: input.operation,
          outcome: recorded.outcome,
          durationMs,
        })
        this.log('info', TELEMETRY_LOG_EVENTS.commandExecuted, {
          operation: input.operation,
          outcome: recorded.outcome,
          replay: recorded.replay,
          ...(recorded.requestId === undefined ? {} : { requestId: recorded.requestId }),
          ...(recorded.auditId === undefined ? {} : { auditId: recorded.auditId }),
          ...(recorded.effectCount === undefined ? {} : { effectCount: recorded.effectCount }),
          ...(recorded.warningCount === undefined ? {} : { warningCount: recorded.warningCount }),
          idempotencyScope: input.idempotencyScope,
          actorKind: input.actorKind,
          roleCode: input.roleCode,
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          durationMs: Math.round(durationMs * 100) / 100,
        })
        return result
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt)
        const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
        if (isSqliteBusyError(error)) {
          this.metrics.recordSqliteBusy()
          applyAllowlistedAttributes(span, { [TELEMETRY_ATTRIBUTES.dbSqliteCode]: errorCode })
        }
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.commandOutcome]: 'failed',
          [TELEMETRY_ATTRIBUTES.commandReplay]: false,
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordCommandExecution({
          operation: input.operation,
          outcome: 'failed',
          durationMs,
        })
        this.log('warn', TELEMETRY_LOG_EVENTS.commandFailed, {
          operation: input.operation,
          outcome: 'failed',
          replay: false,
          idempotencyScope: input.idempotencyScope,
          actorKind: input.actorKind,
          roleCode: input.roleCode,
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          durationMs: Math.round(durationMs * 100) / 100,
          errorType,
          ...(errorCode === undefined ? {} : { errorCode }),
        })
        throw error
      } finally {
        span.end()
      }
    })
  }

  runTransactionSpan<T>(input: SqliteTransactionSpanInput, fn: () => T): T {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.sqliteTransaction, {
      kind: SpanKind.INTERNAL,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.dbSystem]: 'sqlite',
        [TELEMETRY_ATTRIBUTES.dbTransactionMode]: input.mode,
        [TELEMETRY_ATTRIBUTES.dbTransactionNested]: input.nested,
      }),
    })
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, () => {
      try {
        const result = fn()
        const durationMs = Math.max(0, performance.now() - startedAt)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.dbTransactionOutcome]: 'committed',
          [TELEMETRY_ATTRIBUTES.dbTransactionDurationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordSqliteTransaction({
          mode: input.mode,
          outcome: 'committed',
          durationMs,
        })
        this.log('debug', TELEMETRY_LOG_EVENTS.sqliteTransactionCompleted, {
          txMode: input.mode,
          txNested: input.nested,
          outcome: 'committed',
          durationMs: Math.round(durationMs * 100) / 100,
        })
        return result
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt)
        const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
        if (isSqliteBusyError(error)) {
          this.metrics.recordSqliteBusy()
          applyAllowlistedAttributes(span, { [TELEMETRY_ATTRIBUTES.dbSqliteCode]: errorCode })
        }
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.dbTransactionOutcome]: 'rolled_back',
          [TELEMETRY_ATTRIBUTES.dbTransactionDurationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordSqliteTransaction({
          mode: input.mode,
          outcome: 'rolled_back',
          durationMs,
        })
        this.log('warn', TELEMETRY_LOG_EVENTS.sqliteTransactionFailed, {
          txMode: input.mode,
          txNested: input.nested,
          outcome: 'rolled_back',
          durationMs: Math.round(durationMs * 100) / 100,
          errorType,
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(isSqliteBusyError(error) && errorCode !== undefined ? { sqliteCode: errorCode } : {}),
        })
        throw error
      } finally {
        span.end()
      }
    })
  }

  async runOutboxSpan<T>(
    input: OutboxSpanInput,
    fn: (recordStatus: (status: string) => void) => Promise<T>,
  ): Promise<T> {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.outboxDispatch, {
      kind: SpanKind.CONSUMER,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.outboxKind]: input.kind,
        [TELEMETRY_ATTRIBUTES.outboxEventId]: input.eventId,
        [TELEMETRY_ATTRIBUTES.outboxAttempt]: input.attempt,
        [TELEMETRY_ATTRIBUTES.correlationId]: input.correlationId,
        [TELEMETRY_ATTRIBUTES.workspaceId]: input.workspaceId,
        [TELEMETRY_ATTRIBUTES.workspaceEpoch]: input.epoch,
      }),
    })
    let status = 'completed'
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, async () => {
      try {
        const result = await fn((nextStatus) => {
          status = nextStatus
        })
        const durationMs = Math.max(0, performance.now() - startedAt)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.outboxStatus]: status,
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordOutboxDispatch({ kind: input.kind, status })
        this.log('info', TELEMETRY_LOG_EVENTS.outboxDispatched, {
          outboxKind: input.kind,
          outboxEventId: input.eventId,
          outboxAttempt: input.attempt,
          outboxStatus: status,
          correlationId: input.correlationId,
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          durationMs: Math.round(durationMs * 100) / 100,
        })
        return result
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt)
        const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.outboxStatus]: 'error',
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordOutboxDispatch({ kind: input.kind, status: 'error' })
        this.log('warn', TELEMETRY_LOG_EVENTS.outboxDispatched, {
          outboxKind: input.kind,
          outboxEventId: input.eventId,
          outboxAttempt: input.attempt,
          outboxStatus: 'error',
          correlationId: input.correlationId,
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          durationMs: Math.round(durationMs * 100) / 100,
          errorType,
          ...(errorCode === undefined ? {} : { errorCode }),
        })
        throw error
      } finally {
        span.end()
      }
    })
  }

  #startNarrowPortSpan(input: NarrowPortSpanInput) {
    const startedAt = performance.now()
    const reliability = input.reliability ?? NARROW_PORT_RELIABILITY[input.portKey]
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.narrowPortCall, {
      kind: SpanKind.CLIENT,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.portKey]: input.portKey,
        [TELEMETRY_ATTRIBUTES.portProvider]: input.provider,
        [TELEMETRY_ATTRIBUTES.portReliability]: reliability,
        ...(input.accessLevel === undefined ? {} : { [TELEMETRY_ATTRIBUTES.portAccessLevel]: input.accessLevel }),
        [TELEMETRY_ATTRIBUTES.portOperation]: input.operation,
      }),
    })
    return { startedAt, reliability, span }
  }

  #finishNarrowPortSuccess(
    input: NarrowPortSpanInput,
    reliability: NarrowPortReliabilityCategory,
    span: Span,
    startedAt: number,
    meta: NarrowPortSpanResultMeta,
  ): void {
    const durationMs = Math.max(0, performance.now() - startedAt)
    applyAllowlistedAttributes(span, {
      [TELEMETRY_ATTRIBUTES.portStatus]: meta.status,
      ...(meta.resultCount === undefined ? {} : { [TELEMETRY_ATTRIBUTES.portResultCount]: meta.resultCount }),
      [TELEMETRY_ATTRIBUTES.portDurationMs]: Math.round(durationMs * 100) / 100,
    })
    this.metrics.recordNarrowPortCall({
      portKey: input.portKey,
      provider: input.provider,
      operation: input.operation,
      status: meta.status,
      durationMs,
    })
    this.log('info', TELEMETRY_LOG_EVENTS.narrowPortCalled, {
      portKey: input.portKey,
      portProvider: input.provider,
      portReliability: reliability,
      ...(input.accessLevel === undefined ? {} : { portAccessLevel: input.accessLevel }),
      portOperation: input.operation,
      portStatus: meta.status,
      ...(meta.resultCount === undefined ? {} : { portResultCount: meta.resultCount }),
      durationMs: Math.round(durationMs * 100) / 100,
    })
  }

  #finishNarrowPortError(
    input: NarrowPortSpanInput,
    reliability: NarrowPortReliabilityCategory,
    span: Span,
    startedAt: number,
    error: unknown,
  ): void {
    const durationMs = Math.max(0, performance.now() - startedAt)
    const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
    applyAllowlistedAttributes(span, {
      [TELEMETRY_ATTRIBUTES.portStatus]: 'error',
      [TELEMETRY_ATTRIBUTES.portDurationMs]: Math.round(durationMs * 100) / 100,
    })
    this.metrics.recordNarrowPortCall({
      portKey: input.portKey,
      provider: input.provider,
      operation: input.operation,
      status: 'error',
      durationMs,
    })
    this.log('warn', TELEMETRY_LOG_EVENTS.narrowPortFailed, {
      portKey: input.portKey,
      portProvider: input.provider,
      portReliability: reliability,
      ...(input.accessLevel === undefined ? {} : { portAccessLevel: input.accessLevel }),
      portOperation: input.operation,
      portStatus: 'error',
      durationMs: Math.round(durationMs * 100) / 100,
      errorType,
      ...(errorCode === undefined ? {} : { errorCode }),
    })
  }

  /**
   * 面向 11 个院内集成窄端口的同步埋点包装器。
   * 已接入 `external-evidence-source`，其余窄端口适配器可直接复用。
   */
  runNarrowPortSpan<T>(
    input: NarrowPortSpanInput,
    fn: (recordMeta: (meta: NarrowPortSpanResultMeta) => void) => T,
  ): T {
    const { startedAt, reliability, span } = this.#startNarrowPortSpan(input)
    let meta: NarrowPortSpanResultMeta = { status: 'ok' }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, () => {
      try {
        const result = fn((nextMeta) => {
          meta = nextMeta
        })
        this.#finishNarrowPortSuccess(input, reliability, span, startedAt, meta)
        return result
      } catch (error) {
        this.#finishNarrowPortError(input, reliability, span, startedAt, error)
        throw error
      } finally {
        span.end()
      }
    })
  }

  /** 面向 11 个院内集成窄端口的异步埋点包装器。 */
  async runNarrowPortSpanAsync<T>(
    input: NarrowPortSpanInput,
    fn: (recordMeta: (meta: NarrowPortSpanResultMeta) => void) => Promise<T>,
  ): Promise<T> {
    const { startedAt, reliability, span } = this.#startNarrowPortSpan(input)
    let meta: NarrowPortSpanResultMeta = { status: 'ok' }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, async () => {
      try {
        const result = await fn((nextMeta) => {
          meta = nextMeta
        })
        this.#finishNarrowPortSuccess(input, reliability, span, startedAt, meta)
        return result
      } catch (error) {
        this.#finishNarrowPortError(input, reliability, span, startedAt, error)
        throw error
      } finally {
        span.end()
      }
    })
  }

  #startInboundPipelineSpan(input: InboundPipelineSpanInput) {
    const startedAt = performance.now()
    const safeMessageId = this.#pseudonymizeInboundMessageId(input.messageId)
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.inboundPipeline, {
      kind: SpanKind.CONSUMER,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.inboundPortKey]: input.portKey,
        [TELEMETRY_ATTRIBUTES.inboundSourceSystem]: input.sourceSystem,
        [TELEMETRY_ATTRIBUTES.inboundStage]: input.stage,
        ...(safeMessageId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundMessageId]: safeMessageId }),
        ...(input.sequence === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundSequence]: input.sequence }),
        ...(input.deadLetterId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundDeadLetterId]: input.deadLetterId }),
        ...(input.payloadSha256 === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundPayloadSha256]: input.payloadSha256 }),
        ...(input.failureKind === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundFailureKind]: input.failureKind }),
        ...(input.workspaceId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.workspaceId]: input.workspaceId }),
        ...(input.epoch === undefined ? {} : { [TELEMETRY_ATTRIBUTES.workspaceEpoch]: input.epoch }),
      }),
    })
    return { startedAt, span }
  }

  #finishInboundPipelineSuccess(
    input: InboundPipelineSpanInput,
    span: Span,
    startedAt: number,
    meta: InboundPipelineSpanResultMeta,
  ): void {
    const durationMs = Math.max(0, performance.now() - startedAt)
    const safeMessageId = this.#pseudonymizeInboundMessageId(input.messageId)
    const deadLetterId = meta.deadLetterId ?? input.deadLetterId
    const failureKind = meta.failureKind ?? input.failureKind
    applyAllowlistedAttributes(span, {
      [TELEMETRY_ATTRIBUTES.inboundOutcome]: meta.outcome,
      ...(meta.itemCount === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundItemCount]: meta.itemCount }),
      ...(deadLetterId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundDeadLetterId]: deadLetterId }),
      ...(failureKind === undefined ? {} : { [TELEMETRY_ATTRIBUTES.inboundFailureKind]: failureKind }),
      [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
    })
    this.metrics.recordInboundEvent({
      portKey: input.portKey,
      stage: input.stage,
      outcome: meta.outcome,
    })
    this.log('info', TELEMETRY_LOG_EVENTS.inboundStageCompleted, {
      portKey: input.portKey,
      sourceSystem: input.sourceSystem,
      inboundStage: input.stage,
      outcome: meta.outcome,
      ...(safeMessageId === undefined ? {} : { messageId: safeMessageId }),
      ...(input.sequence === undefined ? {} : { sequence: input.sequence }),
      ...(deadLetterId === undefined ? {} : { deadLetterId }),
      ...(input.payloadSha256 === undefined ? {} : { payloadSha256: input.payloadSha256 }),
      ...(failureKind === undefined ? {} : { failureKind }),
      ...(meta.itemCount === undefined ? {} : { itemCount: meta.itemCount }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
      durationMs: Math.round(durationMs * 100) / 100,
    })
  }

  #finishInboundPipelineError(
    input: InboundPipelineSpanInput,
    span: Span,
    startedAt: number,
    error: unknown,
  ): void {
    const durationMs = Math.max(0, performance.now() - startedAt)
    const safeMessageId = this.#pseudonymizeInboundMessageId(input.messageId)
    const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
    applyAllowlistedAttributes(span, {
      [TELEMETRY_ATTRIBUTES.inboundOutcome]: 'error',
      [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
    })
    this.metrics.recordInboundEvent({
      portKey: input.portKey,
      stage: input.stage,
      outcome: 'error',
    })
    this.log('warn', TELEMETRY_LOG_EVENTS.inboundStageFailed, {
      portKey: input.portKey,
      sourceSystem: input.sourceSystem,
      inboundStage: input.stage,
      outcome: 'error',
      ...(safeMessageId === undefined ? {} : { messageId: safeMessageId }),
      ...(input.sequence === undefined ? {} : { sequence: input.sequence }),
      ...(input.deadLetterId === undefined ? {} : { deadLetterId: input.deadLetterId }),
      ...(input.payloadSha256 === undefined ? {} : { payloadSha256: input.payloadSha256 }),
      ...(input.failureKind === undefined ? {} : { failureKind: input.failureKind }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
      durationMs: Math.round(durationMs * 100) / 100,
      errorType,
      ...(errorCode === undefined ? {} : { errorCode }),
    })
  }

  /**
   * 面向内核入站可靠性管道（游标、心跳、缺口补拉、死信入队/重试/丢弃/清理）的同步埋点包装器。
   * 仅记录引用编号与报文 SHA-256 哈希，绝不记录报文原文。
   */
  runInboundPipelineSpan<T>(
    input: InboundPipelineSpanInput,
    fn: (recordMeta: (meta: InboundPipelineSpanResultMeta) => void) => T,
  ): T {
    const { startedAt, span } = this.#startInboundPipelineSpan(input)
    let meta: InboundPipelineSpanResultMeta = { outcome: 'ok' }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, () => {
      try {
        const result = fn((nextMeta) => {
          meta = nextMeta
        })
        this.#finishInboundPipelineSuccess(input, span, startedAt, meta)
        return result
      } catch (error) {
        this.#finishInboundPipelineError(input, span, startedAt, error)
        throw error
      } finally {
        span.end()
      }
    })
  }

  /** 面向内核入站可靠性管道的异步埋点包装器。 */
  async runInboundPipelineSpanAsync<T>(
    input: InboundPipelineSpanInput,
    fn: (recordMeta: (meta: InboundPipelineSpanResultMeta) => void) => Promise<T>,
  ): Promise<T> {
    const { startedAt, span } = this.#startInboundPipelineSpan(input)
    let meta: InboundPipelineSpanResultMeta = { outcome: 'ok' }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, async () => {
      try {
        const result = await fn((nextMeta) => {
          meta = nextMeta
        })
        this.#finishInboundPipelineSuccess(input, span, startedAt, meta)
        return result
      } catch (error) {
        this.#finishInboundPipelineError(input, span, startedAt, error)
        throw error
      } finally {
        span.end()
      }
    })
  }

  async runAgentInvocationSpan<T>(
    input: AgentInvokeSpanInput,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.agentInvoke, {
      kind: SpanKind.INTERNAL,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.genAiOperationName]: input.operation,
        [TELEMETRY_ATTRIBUTES.genAiConversationId]: input.sessionId,
        ...(input.sessionKind === undefined ? {} : { [TELEMETRY_ATTRIBUTES.agentSessionKind]: input.sessionKind }),
        [TELEMETRY_ATTRIBUTES.genAiProviderName]: input.provider,
        [TELEMETRY_ATTRIBUTES.genAiRequestModel]: input.model,
        [TELEMETRY_ATTRIBUTES.workspaceId]: input.workspaceId,
        [TELEMETRY_ATTRIBUTES.workspaceEpoch]: input.epoch,
      }),
    })
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, async () => {
      try {
        const result = await fn()
        const durationMs = Math.max(0, performance.now() - startedAt)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordAgentInvocation({
          operation: input.operation,
          provider: input.provider,
          model: input.model,
          outcome: 'succeeded',
          durationMs,
        })
        this.log('info', TELEMETRY_LOG_EVENTS.agentInvoked, {
          genAiOperation: input.operation,
          sessionId: input.sessionId,
          ...(input.sessionKind === undefined ? {} : { sessionKind: input.sessionKind }),
          provider: input.provider,
          model: input.model,
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          outcome: 'succeeded',
          durationMs: Math.round(durationMs * 100) / 100,
        })
        return result
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt)
        const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordAgentInvocation({
          operation: input.operation,
          provider: input.provider,
          model: input.model,
          outcome: 'failed',
          durationMs,
        })
        this.log('warn', TELEMETRY_LOG_EVENTS.agentInvoked, {
          genAiOperation: input.operation,
          sessionId: input.sessionId,
          ...(input.sessionKind === undefined ? {} : { sessionKind: input.sessionKind }),
          provider: input.provider,
          model: input.model,
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          outcome: 'failed',
          durationMs: Math.round(durationMs * 100) / 100,
          errorType,
          ...(errorCode === undefined ? {} : { errorCode }),
        })
        throw error
      } finally {
        span.end()
      }
    })
  }

  /**
   * 为流式或非流式大模型推理开启 GenAI 推理 span（`gen_ai.operation.name = 'chat'`）。
   * 推理结束时调用一次 `finish(...)`；仅记录引用编号、模型与提供方、Token 计数、结束原因与延迟，
   * 严禁记录提示词、系统指令或模型输出正文。
   */
  startAgentInferenceSpan(input: AgentInferenceSpanInput): AgentInferenceSpanHandle {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.agentInference, {
      kind: SpanKind.CLIENT,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.genAiOperationName]: 'chat',
        [TELEMETRY_ATTRIBUTES.genAiProviderName]: input.provider,
        [TELEMETRY_ATTRIBUTES.genAiRequestModel]: input.requestModel,
        ...(input.sessionId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.genAiConversationId]: input.sessionId }),
        ...(input.modelUsageAttemptId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.agentModelUsageAttemptId]: input.modelUsageAttemptId }),
        ...(input.workspaceId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.workspaceId]: input.workspaceId }),
        ...(input.epoch === undefined ? {} : { [TELEMETRY_ATTRIBUTES.workspaceEpoch]: input.epoch }),
      }),
    })
    let finished = false
    return {
      finish: (result: AgentInferenceSpanFinish): void => {
        if (finished) return
        finished = true
        const durationMs = Math.max(0, performance.now() - startedAt)
        const spanCtx = span.spanContext()
        const traceFields = trace.isSpanContextValid(spanCtx)
          ? { trace_id: spanCtx.traceId, span_id: spanCtx.spanId }
          : {}
        applyAllowlistedAttributes(span, {
          ...(result.responseModel === undefined ? {} : { [TELEMETRY_ATTRIBUTES.genAiResponseModel]: result.responseModel }),
          ...(result.finishReason === undefined ? {} : { [TELEMETRY_ATTRIBUTES.genAiResponseFinishReason]: result.finishReason }),
          ...(result.inputTokens === undefined ? {} : { [TELEMETRY_ATTRIBUTES.genAiUsageInputTokens]: result.inputTokens }),
          ...(result.outputTokens === undefined ? {} : { [TELEMETRY_ATTRIBUTES.genAiUsageOutputTokens]: result.outputTokens }),
          ...(result.ttftMs === undefined ? {} : { [TELEMETRY_ATTRIBUTES.agentTtftMs]: result.ttftMs }),
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        let errorType: string | undefined
        let errorCode: string | undefined
        if (result.outcome !== 'succeeded') {
          if (result.error !== undefined) {
            const safeErr = recordSafeErrorOnSpan(span, result.error)
            errorType = safeErr.errorType
            errorCode = safeErr.errorCode
          } else {
            span.setStatus({ code: SpanStatusCode.ERROR })
          }
        }
        span.end()
        this.metrics.recordAgentInvocation({
          operation: 'chat',
          provider: input.provider,
          model: result.responseModel ?? input.requestModel,
          outcome: result.outcome,
          durationMs,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
        })
        const isFailure = result.outcome !== 'succeeded'
        this.log(
          isFailure ? 'warn' : 'info',
          isFailure ? TELEMETRY_LOG_EVENTS.agentInferenceFailed : TELEMETRY_LOG_EVENTS.agentInferenceCompleted,
          {
            ...traceFields,
            genAiOperation: 'chat',
            provider: input.provider,
            model: input.requestModel,
            ...(result.responseModel === undefined ? {} : { responseModel: result.responseModel }),
            ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
            ...(input.modelUsageAttemptId === undefined ? {} : { modelUsageAttemptId: input.modelUsageAttemptId }),
            ...(result.finishReason === undefined ? {} : { finishReason: result.finishReason }),
            ...(result.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }),
            ...(result.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }),
            ...(result.ttftMs === undefined ? {} : { ttftMs: result.ttftMs }),
            ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
            ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
            outcome: result.outcome,
            durationMs: Math.round(durationMs * 100) / 100,
            ...(errorType === undefined ? {} : { errorType }),
            ...(errorCode === undefined ? {} : { errorCode }),
          },
        )
      },
    }
  }

  async runAgentToolSpan<T>(
    input: AgentToolSpanInput,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(TELEMETRY_SPAN_NAMES.agentTool, {
      kind: SpanKind.INTERNAL,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.genAiOperationName]: 'execute_tool',
        [TELEMETRY_ATTRIBUTES.genAiToolName]: input.toolName,
        ...(input.conversationId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.genAiConversationId]: input.conversationId }),
        ...(input.hisOperationId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.agentHisOperationId]: input.hisOperationId }),
      }),
    })
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, async () => {
      try {
        const result = await fn()
        const durationMs = Math.max(0, performance.now() - startedAt)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.agentToolOutcome]: 'succeeded',
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordAgentToolCall({ toolName: input.toolName, outcome: 'succeeded' })
        this.log('info', TELEMETRY_LOG_EVENTS.agentToolCompleted, {
          genAiOperation: 'execute_tool',
          toolName: input.toolName,
          ...(input.conversationId === undefined ? {} : { sessionId: input.conversationId }),
          ...(input.hisOperationId === undefined ? {} : { hisOperationId: input.hisOperationId }),
          outcome: 'succeeded',
          durationMs: Math.round(durationMs * 100) / 100,
        })
        return result
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt)
        const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
        applyAllowlistedAttributes(span, {
          [TELEMETRY_ATTRIBUTES.agentToolOutcome]: 'failed',
          [TELEMETRY_ATTRIBUTES.durationMs]: Math.round(durationMs * 100) / 100,
        })
        this.metrics.recordAgentToolCall({ toolName: input.toolName, outcome: 'failed' })
        this.log('warn', TELEMETRY_LOG_EVENTS.agentToolFailed, {
          genAiOperation: 'execute_tool',
          toolName: input.toolName,
          ...(input.conversationId === undefined ? {} : { sessionId: input.conversationId }),
          ...(input.hisOperationId === undefined ? {} : { hisOperationId: input.hisOperationId }),
          outcome: 'failed',
          durationMs: Math.round(durationMs * 100) / 100,
          errorType,
          ...(errorCode === undefined ? {} : { errorCode }),
        })
        throw error
      } finally {
        span.end()
      }
    })
  }

  #changesetSpanName(stage: ChangesetTelemetryStage): string {
    switch (stage) {
      case 'preview':
        return TELEMETRY_SPAN_NAMES.changesetPreview
      case 'freeze':
        return TELEMETRY_SPAN_NAMES.changesetFreeze
      case 'group_execute':
        return TELEMETRY_SPAN_NAMES.changesetGroupExecute
      case 'recover':
      case 'startup_recover':
        return TELEMETRY_SPAN_NAMES.changesetRecover
    }
  }

  #changesetLogEvent(stage: ChangesetTelemetryStage, failed: boolean): TelemetryLogEvent {
    switch (stage) {
      case 'preview':
        return failed ? TELEMETRY_LOG_EVENTS.changesetPreviewFailed : TELEMETRY_LOG_EVENTS.changesetPreviewCompleted
      case 'freeze':
        return failed ? TELEMETRY_LOG_EVENTS.changesetFreezeFailed : TELEMETRY_LOG_EVENTS.changesetFreezeCompleted
      case 'group_execute':
        return failed ? TELEMETRY_LOG_EVENTS.changesetGroupFailed : TELEMETRY_LOG_EVENTS.changesetGroupExecuted
      case 'recover':
      case 'startup_recover':
        return failed ? TELEMETRY_LOG_EVENTS.changesetRecoverFailed : TELEMETRY_LOG_EVENTS.changesetRecoverCompleted
    }
  }

  #startChangesetSpan(input: ChangesetSpanInput): { readonly startedAt: number; readonly span: Span } {
    const startedAt = performance.now()
    const span = this.#tracer.startSpan(this.#changesetSpanName(input.stage), {
      kind: SpanKind.INTERNAL,
      attributes: filterAllowlistedSpanAttributes({
        [TELEMETRY_ATTRIBUTES.changesetStage]: input.stage,
        ...(input.changesetId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetId]: input.changesetId }),
        ...(input.runId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetRunId]: input.runId }),
        ...(input.subjectKind === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetSubjectKind]: input.subjectKind }),
        ...(input.groupId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetGroupId]: input.groupId }),
        ...(input.groupKind === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetGroupKind]: input.groupKind }),
        ...(input.executionBinding === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetExecutionBinding]: input.executionBinding }),
        ...(input.recoverAction === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetRecoverAction]: input.recoverAction }),
        ...(input.groupCount === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetGroupCount]: input.groupCount }),
        ...(input.workspaceId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.workspaceId]: input.workspaceId }),
        ...(input.epoch === undefined ? {} : { [TELEMETRY_ATTRIBUTES.workspaceEpoch]: input.epoch }),
      }),
    })
    return { startedAt, span }
  }

  #finishChangesetSpanSuccess(
    input: ChangesetSpanInput,
    span: Span,
    startedAt: number,
    meta: ChangesetSpanResultMeta,
  ): void {
    const durationMs = Math.max(0, performance.now() - startedAt)
    const roundedDurationMs = Math.round(durationMs * 100) / 100
    const resolvedGroupKind = meta.groupKind ?? input.groupKind ?? 'batch'
    const resolvedChangesetId = meta.changesetId ?? input.changesetId
    const resolvedRunId = meta.runId ?? input.runId
    const resolvedGroupId = meta.groupId ?? input.groupId
    const resolvedBinding = meta.executionBinding ?? input.executionBinding
    const resolvedGroupCount = meta.groupCount ?? input.groupCount
    applyAllowlistedAttributes(span, {
      ...(resolvedChangesetId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetId]: resolvedChangesetId }),
      ...(resolvedRunId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetRunId]: resolvedRunId }),
      ...(resolvedGroupId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetGroupId]: resolvedGroupId }),
      [TELEMETRY_ATTRIBUTES.changesetGroupKind]: resolvedGroupKind,
      ...(resolvedBinding === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetExecutionBinding]: resolvedBinding }),
      ...(resolvedGroupCount === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetGroupCount]: resolvedGroupCount }),
      ...(meta.degraded === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetDegraded]: meta.degraded }),
      [TELEMETRY_ATTRIBUTES.changesetOutcome]: meta.outcome,
      [TELEMETRY_ATTRIBUTES.durationMs]: roundedDurationMs,
    })
    this.metrics.recordChangesetStage({
      stage: input.stage,
      groupKind: resolvedGroupKind,
      outcome: meta.outcome,
      durationMs,
    })
    this.log('info', this.#changesetLogEvent(input.stage, false), {
      changesetStage: input.stage,
      ...(resolvedChangesetId === undefined ? {} : { changesetId: resolvedChangesetId }),
      ...(resolvedRunId === undefined ? {} : { changesetRunId: resolvedRunId }),
      ...(input.subjectKind === undefined ? {} : { subjectKind: input.subjectKind }),
      ...(resolvedGroupId === undefined ? {} : { groupId: resolvedGroupId }),
      groupKind: resolvedGroupKind,
      ...(resolvedBinding === undefined ? {} : { executionBinding: resolvedBinding }),
      ...(input.recoverAction === undefined ? {} : { recoverAction: input.recoverAction }),
      ...(resolvedGroupCount === undefined ? {} : { groupCount: resolvedGroupCount }),
      ...(meta.degraded === undefined ? {} : { degraded: meta.degraded }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
      outcome: meta.outcome,
      durationMs: roundedDurationMs,
    })
  }

  #finishChangesetSpanError(
    input: ChangesetSpanInput,
    span: Span,
    startedAt: number,
    meta: ChangesetSpanResultMeta,
    error: unknown,
  ): void {
    const durationMs = Math.max(0, performance.now() - startedAt)
    const roundedDurationMs = Math.round(durationMs * 100) / 100
    const { errorType, errorCode } = recordSafeErrorOnSpan(span, error)
    const resolvedGroupKind = meta.groupKind ?? input.groupKind ?? 'batch'
    const resolvedOutcome = meta.outcome === 'ok' ? 'failed' : meta.outcome
    const resolvedChangesetId = meta.changesetId ?? input.changesetId
    const resolvedRunId = meta.runId ?? input.runId
    const resolvedGroupId = meta.groupId ?? input.groupId
    const resolvedBinding = meta.executionBinding ?? input.executionBinding
    const resolvedGroupCount = meta.groupCount ?? input.groupCount
    applyAllowlistedAttributes(span, {
      ...(resolvedChangesetId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetId]: resolvedChangesetId }),
      ...(resolvedRunId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetRunId]: resolvedRunId }),
      ...(resolvedGroupId === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetGroupId]: resolvedGroupId }),
      [TELEMETRY_ATTRIBUTES.changesetGroupKind]: resolvedGroupKind,
      ...(resolvedBinding === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetExecutionBinding]: resolvedBinding }),
      ...(resolvedGroupCount === undefined ? {} : { [TELEMETRY_ATTRIBUTES.changesetGroupCount]: resolvedGroupCount }),
      [TELEMETRY_ATTRIBUTES.changesetOutcome]: resolvedOutcome,
      [TELEMETRY_ATTRIBUTES.durationMs]: roundedDurationMs,
    })
    this.metrics.recordChangesetStage({
      stage: input.stage,
      groupKind: resolvedGroupKind,
      outcome: resolvedOutcome,
      durationMs,
    })
    this.log('warn', this.#changesetLogEvent(input.stage, true), {
      changesetStage: input.stage,
      ...(resolvedChangesetId === undefined ? {} : { changesetId: resolvedChangesetId }),
      ...(resolvedRunId === undefined ? {} : { changesetRunId: resolvedRunId }),
      ...(input.subjectKind === undefined ? {} : { subjectKind: input.subjectKind }),
      ...(resolvedGroupId === undefined ? {} : { groupId: resolvedGroupId }),
      groupKind: resolvedGroupKind,
      ...(resolvedBinding === undefined ? {} : { executionBinding: resolvedBinding }),
      ...(input.recoverAction === undefined ? {} : { recoverAction: input.recoverAction }),
      ...(resolvedGroupCount === undefined ? {} : { groupCount: resolvedGroupCount }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
      outcome: resolvedOutcome,
      durationMs: roundedDurationMs,
      errorType,
      ...(errorCode === undefined ? {} : { errorCode }),
    })
  }

  /**
   * 面向待签批变更签批与恢复流水线的同步埋点包装器：
   * 仅允许记录白名单编号、组类型、结果与耗时，绝不含临床正文或患者 PII。
   */
  runChangesetSpan<T>(
    input: ChangesetSpanInput,
    fn: (recordMeta: (meta: ChangesetSpanResultMeta) => void) => T,
  ): T {
    const { startedAt, span } = this.#startChangesetSpan(input)
    let meta: ChangesetSpanResultMeta = { outcome: 'ok' }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, () => {
      try {
        const result = fn((nextMeta) => {
          meta = nextMeta
        })
        this.#finishChangesetSpanSuccess(input, span, startedAt, meta)
        return result
      } catch (error) {
        this.#finishChangesetSpanError(input, span, startedAt, meta, error)
        throw error
      } finally {
        span.end()
      }
    })
  }

  /** 面向待签批变更签批与恢复流水线的异步埋点包装器。 */
  async runChangesetSpanAsync<T>(
    input: ChangesetSpanInput,
    fn: (recordMeta: (meta: ChangesetSpanResultMeta) => void) => Promise<T>,
  ): Promise<T> {
    const { startedAt, span } = this.#startChangesetSpan(input)
    let meta: ChangesetSpanResultMeta = { outcome: 'ok' }
    const activeCtx = trace.setSpan(otelContext.active(), span)
    return otelContext.with(activeCtx, async () => {
      try {
        const result = await fn((nextMeta) => {
          meta = nextMeta
        })
        this.#finishChangesetSpanSuccess(input, span, startedAt, meta)
        return result
      } catch (error) {
        this.#finishChangesetSpanError(input, span, startedAt, meta, error)
        throw error
      } finally {
        span.end()
      }
    })
  }

  async forceFlush(): Promise<void> {
    if (this.#closed) return
    await this.#provider.forceFlush()
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#runtimeCollector = undefined
    await this.#provider.forceFlush().catch(() => undefined)
    await this.#provider.shutdown()
  }

  set #runtimeCollector(collector: RuntimeHealthMetricsCollector | undefined) {
    this.metrics.setRuntimeCollector(collector)
  }
}

export function createClinMeshTelemetry(options: ClinMeshTelemetryOptions = {}): ClinMeshTelemetry {
  return new ClinMeshTelemetry(options)
}

const NOOP_NARROW_PORT_META = (_meta: NarrowPortSpanResultMeta): void => {}
const NOOP_INBOUND_META = (_meta: InboundPipelineSpanResultMeta): void => {}
const NOOP_CHANGESET_META = (_meta: ChangesetSpanResultMeta): void => {}

/**
 * 可选遥测的窄端口同步埋点 helper：当 `telemetry` 未注入时直接零开销透传调用，
 * 供 11 个院内集成窄端口实现与参考适配器统一接入。
 */
export function withNarrowPortTelemetry<T>(
  telemetry: ClinMeshTelemetry | undefined,
  input: NarrowPortSpanInput,
  fn: (recordMeta: (meta: NarrowPortSpanResultMeta) => void) => T,
): T {
  if (telemetry === undefined) {
    return fn(NOOP_NARROW_PORT_META)
  }
  return telemetry.runNarrowPortSpan(input, fn)
}

/**
 * 可选遥测的窄端口异步埋点 helper：当 `telemetry` 未注入时直接零开销透传调用，
 * 供异步院内集成窄端口与外部参考适配器统一接入。
 */
export async function withNarrowPortTelemetryAsync<T>(
  telemetry: ClinMeshTelemetry | undefined,
  input: NarrowPortSpanInput,
  fn: (recordMeta: (meta: NarrowPortSpanResultMeta) => void) => Promise<T>,
): Promise<T> {
  if (telemetry === undefined) {
    return fn(NOOP_NARROW_PORT_META)
  }
  return telemetry.runNarrowPortSpanAsync(input, fn)
}

/**
 * 可选遥测的内核入站可靠性管道同步埋点 helper：仅允许传入引用编号与报文 SHA-256 哈希，
 * 供入站游标、心跳、缺口补拉与死信生命周期统一调用。
 */
export function withInboundPipelineTelemetry<T>(
  telemetry: ClinMeshTelemetry | undefined,
  input: InboundPipelineSpanInput,
  fn: (recordMeta: (meta: InboundPipelineSpanResultMeta) => void) => T,
): T {
  if (telemetry === undefined) {
    return fn(NOOP_INBOUND_META)
  }
  return telemetry.runInboundPipelineSpan(input, fn)
}

/**
 * 可选遥测的内核入站可靠性管道异步埋点 helper。
 */
export async function withInboundPipelineTelemetryAsync<T>(
  telemetry: ClinMeshTelemetry | undefined,
  input: InboundPipelineSpanInput,
  fn: (recordMeta: (meta: InboundPipelineSpanResultMeta) => void) => Promise<T>,
): Promise<T> {
  if (telemetry === undefined) {
    return fn(NOOP_INBOUND_META)
  }
  return telemetry.runInboundPipelineSpanAsync(input, fn)
}

/**
 * 可选遥测的待签批变更同步埋点 helper：仅允许白名单编号、组类型、结果与耗时字段。
 */
export function withChangesetTelemetry<T>(
  telemetry: ClinMeshTelemetry | undefined,
  input: ChangesetSpanInput,
  fn: (recordMeta: (meta: ChangesetSpanResultMeta) => void) => T,
): T {
  if (telemetry === undefined) {
    return fn(NOOP_CHANGESET_META)
  }
  return telemetry.runChangesetSpan(input, fn)
}

/**
 * 可选遥测的待签批变更异步埋点 helper：仅允许白名单编号、组类型、结果与耗时字段。
 */
export async function withChangesetTelemetryAsync<T>(
  telemetry: ClinMeshTelemetry | undefined,
  input: ChangesetSpanInput,
  fn: (recordMeta: (meta: ChangesetSpanResultMeta) => void) => Promise<T>,
): Promise<T> {
  if (telemetry === undefined) {
    return fn(NOOP_CHANGESET_META)
  }
  return telemetry.runChangesetSpanAsync(input, fn)
}
