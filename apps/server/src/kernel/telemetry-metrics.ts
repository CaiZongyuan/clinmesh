/**
 * 面向独立 `/metrics` 监听器的实例级 Prometheus 指标注册表。
 *
 * 严格使用低基数标签集：绝不接收患者编号、病例编号、会话编号、关联编号、临床正文或密钥。
 */

const DEFAULT_DURATION_BUCKETS_SECONDS = [
  0.005,
  0.01,
  0.025,
  0.05,
  0.1,
  0.25,
  0.5,
  1,
  2.5,
  5,
  10,
] as const

const MAX_LABEL_VALUE_LENGTH = 96
const CONTROL_CHAR_PATTERN = /\p{Cc}/gu

export interface RuntimeHealthMetricsSample {
  readonly sqliteWalBytes?: number | undefined
  readonly outboxBacklogCount?: number | undefined
  readonly dueWorkBacklogCount?: number | undefined
}

export type RuntimeHealthMetricsCollector = () => RuntimeHealthMetricsSample

interface HistogramBucketState {
  readonly buckets: number[]
  sum: number
  count: number
}

function sanitizeLabelValue(value: string): string {
  const cleaned = value.replace(CONTROL_CHAR_PATTERN, ' ').trim()
  if (cleaned.length === 0) return 'unknown'
  return cleaned.length > MAX_LABEL_VALUE_LENGTH
    ? cleaned.slice(0, MAX_LABEL_VALUE_LENGTH)
    : cleaned
}

function escapePrometheusLabel(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('"', '\\"')
}

function serializeLabels(labels: ReadonlyArray<readonly [string, string]>): string {
  if (labels.length === 0) return ''
  const parts = labels.map(([k, v]) => `${k}="${escapePrometheusLabel(sanitizeLabelValue(v))}"`)
  return `{${parts.join(',')}}`
}

function mapKey(labels: ReadonlyArray<readonly [string, string]>): string {
  return labels.map(([k, v]) => `${k}=${sanitizeLabelValue(v)}`).join('\u001f')
}

function formatFloat(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Number.isInteger(value) ? String(value) : Number(value.toFixed(6)).toString()
}

export class ClinMeshMetricsRegistry {
  readonly #startedAtMs = Date.now()
  readonly #counters = new Map<string, {
    readonly help: string
    readonly labelNames: readonly string[]
    readonly values: Map<string, { readonly labels: ReadonlyArray<readonly [string, string]>; value: number }>
  }>()
  readonly #histograms = new Map<string, {
    readonly help: string
    readonly labelNames: readonly string[]
    readonly buckets: readonly number[]
    readonly values: Map<string, { readonly labels: ReadonlyArray<readonly [string, string]>; state: HistogramBucketState }>
  }>()
  #runtimeCollector: RuntimeHealthMetricsCollector | undefined

  constructor() {
    this.#defineCounter(
      'clinmesh_http_requests_total',
      'Total HTTP requests handled by the ClinMesh server.',
      ['method', 'route', 'status_class'],
    )
    this.#defineHistogram(
      'clinmesh_http_request_duration_seconds',
      'HTTP request duration in seconds.',
      ['method', 'route'],
    )
    this.#defineCounter(
      'clinmesh_command_executions_total',
      'Total CommandExecutor invocations by operation and outcome.',
      ['operation', 'outcome'],
    )
    this.#defineHistogram(
      'clinmesh_command_duration_seconds',
      'CommandExecutor execution duration in seconds.',
      ['operation'],
    )
    this.#defineCounter(
      'clinmesh_sqlite_transactions_total',
      'Total SqliteUnitOfWork transactions by mode and outcome.',
      ['mode', 'outcome'],
    )
    this.#defineHistogram(
      'clinmesh_sqlite_transaction_duration_seconds',
      'SqliteUnitOfWork transaction duration in seconds.',
      ['mode'],
    )
    this.#defineCounter(
      'clinmesh_sqlite_busy_total',
      'Total SQLITE_BUSY lock contention errors observed.',
      [],
    )
    this.#defineCounter(
      'clinmesh_outbox_dispatches_total',
      'Total OutboxDispatcher dispatches by kind and completion status.',
      ['kind', 'status'],
    )
    this.#defineCounter(
      'clinmesh_narrow_port_calls_total',
      'Total hospital integration narrow-port calls by port key, provider, operation, and status.',
      ['port_key', 'provider', 'operation', 'status'],
    )
    this.#defineHistogram(
      'clinmesh_narrow_port_duration_seconds',
      'Hospital integration narrow-port call duration in seconds.',
      ['port_key', 'provider'],
    )
    this.#defineCounter(
      'clinmesh_inbound_events_total',
      'Total kernel inbound reliability pipeline operations by port key, stage, and outcome.',
      ['port_key', 'stage', 'outcome'],
    )
    this.#defineCounter(
      'clinmesh_agent_invocations_total',
      'Total agent-runtime operations by GenAI operation name, provider, model, and outcome.',
      ['operation', 'provider', 'model', 'outcome'],
    )
    this.#defineHistogram(
      'clinmesh_agent_inference_duration_seconds',
      'Agent model inference duration in seconds.',
      ['provider', 'model'],
    )
    this.#defineCounter(
      'clinmesh_agent_tokens_total',
      'Total reported agent model tokens by provider, model, and direction.',
      ['provider', 'model', 'direction'],
    )
    this.#defineCounter(
      'clinmesh_agent_tool_calls_total',
      'Total agent tool invocations by tool name and outcome.',
      ['tool_name', 'outcome'],
    )
    this.#defineCounter(
      'clinmesh_changeset_operations_total',
      'Total clinical changeset signing and recovery pipeline operations by stage, group kind, and outcome.',
      ['stage', 'group_kind', 'outcome'],
    )
    this.#defineHistogram(
      'clinmesh_changeset_duration_seconds',
      'Clinical changeset signing and recovery pipeline duration in seconds.',
      ['stage', 'group_kind'],
    )
  }

  setRuntimeCollector(collector: RuntimeHealthMetricsCollector | undefined): void {
    this.#runtimeCollector = collector
  }

  #defineCounter(name: string, help: string, labelNames: readonly string[]): void {
    this.#counters.set(name, { help, labelNames, values: new Map() })
  }

  #defineHistogram(
    name: string,
    help: string,
    labelNames: readonly string[],
    buckets: readonly number[] = DEFAULT_DURATION_BUCKETS_SECONDS,
  ): void {
    this.#histograms.set(name, { help, labelNames, buckets, values: new Map() })
  }

  #incCounter(
    name: string,
    labels: ReadonlyArray<readonly [string, string]>,
    delta = 1,
  ): void {
    if (!Number.isFinite(delta) || delta < 0) return
    const metric = this.#counters.get(name)
    if (metric === undefined) return
    const key = mapKey(labels)
    const existing = metric.values.get(key)
    if (existing !== undefined) {
      existing.value += delta
    } else {
      metric.values.set(key, { labels, value: delta })
    }
  }

  #observeHistogram(
    name: string,
    labels: ReadonlyArray<readonly [string, string]>,
    valueSeconds: number,
  ): void {
    if (!Number.isFinite(valueSeconds) || valueSeconds < 0) return
    const metric = this.#histograms.get(name)
    if (metric === undefined) return
    const key = mapKey(labels)
    let entry = metric.values.get(key)
    if (entry === undefined) {
      entry = {
        labels,
        state: {
          buckets: metric.buckets.map(() => 0),
          sum: 0,
          count: 0,
        },
      }
      metric.values.set(key, entry)
    }
    entry.state.count += 1
    entry.state.sum += valueSeconds
    for (let index = 0; index < metric.buckets.length; index += 1) {
      if (valueSeconds <= metric.buckets[index]!) {
        entry.state.buckets[index] = (entry.state.buckets[index] ?? 0) + 1
      }
    }
  }

  recordHttpRequest(input: {
    readonly method: string
    readonly route: string
    readonly statusCode: number
    readonly durationMs: number
  }): void {
    const statusClass = `${Math.floor(input.statusCode / 100)}xx`
    this.#incCounter('clinmesh_http_requests_total', [
      ['method', input.method.toUpperCase()],
      ['route', input.route],
      ['status_class', statusClass],
    ])
    this.#observeHistogram(
      'clinmesh_http_request_duration_seconds',
      [
        ['method', input.method.toUpperCase()],
        ['route', input.route],
      ],
      Math.max(0, input.durationMs) / 1_000,
    )
  }

  recordCommandExecution(input: {
    readonly operation: string
    readonly outcome: 'committed' | 'replayed' | 'failed'
    readonly durationMs: number
  }): void {
    this.#incCounter('clinmesh_command_executions_total', [
      ['operation', input.operation],
      ['outcome', input.outcome],
    ])
    this.#observeHistogram(
      'clinmesh_command_duration_seconds',
      [['operation', input.operation]],
      Math.max(0, input.durationMs) / 1_000,
    )
  }

  recordSqliteTransaction(input: {
    readonly mode: 'immediate' | 'savepoint'
    readonly outcome: 'committed' | 'rolled_back'
    readonly durationMs: number
  }): void {
    this.#incCounter('clinmesh_sqlite_transactions_total', [
      ['mode', input.mode],
      ['outcome', input.outcome],
    ])
    this.#observeHistogram(
      'clinmesh_sqlite_transaction_duration_seconds',
      [['mode', input.mode]],
      Math.max(0, input.durationMs) / 1_000,
    )
  }

  recordSqliteBusy(): void {
    this.#incCounter('clinmesh_sqlite_busy_total', [])
  }

  recordOutboxDispatch(input: {
    readonly kind: string
    readonly status: string
  }): void {
    this.#incCounter('clinmesh_outbox_dispatches_total', [
      ['kind', input.kind],
      ['status', input.status],
    ])
  }

  recordNarrowPortCall(input: {
    readonly portKey: string
    readonly provider: string
    readonly operation: string
    readonly status: string
    readonly durationMs: number
  }): void {
    this.#incCounter('clinmesh_narrow_port_calls_total', [
      ['port_key', input.portKey],
      ['provider', input.provider],
      ['operation', input.operation],
      ['status', input.status],
    ])
    this.#observeHistogram(
      'clinmesh_narrow_port_duration_seconds',
      [
        ['port_key', input.portKey],
        ['provider', input.provider],
      ],
      Math.max(0, input.durationMs) / 1_000,
    )
  }

  recordInboundEvent(input: {
    readonly portKey: string
    readonly stage: string
    readonly outcome: string
  }): void {
    this.#incCounter('clinmesh_inbound_events_total', [
      ['port_key', input.portKey],
      ['stage', input.stage],
      ['outcome', input.outcome],
    ])
  }

  recordAgentInvocation(input: {
    readonly operation: string
    readonly provider: string
    readonly model: string
    readonly outcome: string
    readonly durationMs?: number | undefined
    readonly inputTokens?: number | undefined
    readonly outputTokens?: number | undefined
  }): void {
    this.#incCounter('clinmesh_agent_invocations_total', [
      ['operation', input.operation],
      ['provider', input.provider],
      ['model', input.model],
      ['outcome', input.outcome],
    ])
    if (input.operation === 'chat' && input.durationMs !== undefined) {
      this.#observeHistogram(
        'clinmesh_agent_inference_duration_seconds',
        [
          ['provider', input.provider],
          ['model', input.model],
        ],
        Math.max(0, input.durationMs) / 1_000,
      )
    }
    if (input.inputTokens !== undefined && input.inputTokens > 0) {
      this.#incCounter(
        'clinmesh_agent_tokens_total',
        [
          ['provider', input.provider],
          ['model', input.model],
          ['direction', 'input'],
        ],
        input.inputTokens,
      )
    }
    if (input.outputTokens !== undefined && input.outputTokens > 0) {
      this.#incCounter(
        'clinmesh_agent_tokens_total',
        [
          ['provider', input.provider],
          ['model', input.model],
          ['direction', 'output'],
        ],
        input.outputTokens,
      )
    }
  }

  recordAgentToolCall(input: {
    readonly toolName: string
    readonly outcome: string
  }): void {
    this.#incCounter('clinmesh_agent_tool_calls_total', [
      ['tool_name', input.toolName],
      ['outcome', input.outcome],
    ])
  }

  recordChangesetStage(input: {
    readonly stage: string
    readonly groupKind: string
    readonly outcome: string
    readonly durationMs: number
  }): void {
    this.#incCounter('clinmesh_changeset_operations_total', [
      ['stage', input.stage],
      ['group_kind', input.groupKind],
      ['outcome', input.outcome],
    ])
    this.#observeHistogram(
      'clinmesh_changeset_duration_seconds',
      [
        ['stage', input.stage],
        ['group_kind', input.groupKind],
      ],
      Math.max(0, input.durationMs) / 1_000,
    )
  }

  /** 以 Prometheus 0.0.4 文本格式渲染全部已注册计数器、直方图与运行时指标。 */
  renderPrometheus(): string {
    const lines: string[] = []

    // Process gauges (always present even before traffic arrives)
    const uptimeSeconds = Math.max(0, (Date.now() - this.#startedAtMs) / 1_000)
    const rssBytes = process.memoryUsage().rss
    lines.push('# HELP clinmesh_process_uptime_seconds ClinMesh process uptime in seconds.')
    lines.push('# TYPE clinmesh_process_uptime_seconds gauge')
    lines.push(`clinmesh_process_uptime_seconds ${formatFloat(uptimeSeconds)}`)

    lines.push('# HELP clinmesh_process_resident_memory_bytes Resident set size memory usage in bytes.')
    lines.push('# TYPE clinmesh_process_resident_memory_bytes gauge')
    lines.push(`clinmesh_process_resident_memory_bytes ${rssBytes}`)

    // Optional runtime gauges
    let sample: RuntimeHealthMetricsSample | undefined
    if (this.#runtimeCollector !== undefined) {
      try {
        sample = this.#runtimeCollector()
      } catch {
        sample = undefined
      }
    }
    lines.push('# HELP clinmesh_sqlite_wal_bytes Current operational SQLite WAL file size in bytes.')
    lines.push('# TYPE clinmesh_sqlite_wal_bytes gauge')
    lines.push(`clinmesh_sqlite_wal_bytes ${sample?.sqliteWalBytes ?? 0}`)

    lines.push('# HELP clinmesh_outbox_backlog_count Current count of queued or claimed outbox events.')
    lines.push('# TYPE clinmesh_outbox_backlog_count gauge')
    lines.push(`clinmesh_outbox_backlog_count ${sample?.outboxBacklogCount ?? 0}`)

    lines.push('# HELP clinmesh_due_work_backlog_count Current count of due work waiting for a worker.')
    lines.push('# TYPE clinmesh_due_work_backlog_count gauge')
    lines.push(`clinmesh_due_work_backlog_count ${sample?.dueWorkBacklogCount ?? 0}`)

    for (const [name, metric] of this.#counters) {
      lines.push(`# HELP ${name} ${metric.help}`)
      lines.push(`# TYPE ${name} counter`)
      if (metric.values.size === 0 && metric.labelNames.length === 0) {
        lines.push(`${name} 0`)
        continue
      }
      const sorted = [...metric.values.entries()].toSorted(([a], [b]) => a.localeCompare(b))
      for (const [, entry] of sorted) {
        lines.push(`${name}${serializeLabels(entry.labels)} ${formatFloat(entry.value)}`)
      }
    }

    for (const [name, metric] of this.#histograms) {
      lines.push(`# HELP ${name} ${metric.help}`)
      lines.push(`# TYPE ${name} histogram`)
      const sorted = [...metric.values.entries()].toSorted(([a], [b]) => a.localeCompare(b))
      for (const [, entry] of sorted) {
        for (let index = 0; index < metric.buckets.length; index += 1) {
          const le = String(metric.buckets[index]!)
          const bucketLabels = [...entry.labels, ['le', le] as const]
          lines.push(`${name}_bucket${serializeLabels(bucketLabels)} ${entry.state.buckets[index] ?? 0}`)
        }
        const infLabels = [...entry.labels, ['le', '+Inf'] as const]
        lines.push(`${name}_bucket${serializeLabels(infLabels)} ${entry.state.count}`)
        lines.push(`${name}_sum${serializeLabels(entry.labels)} ${formatFloat(entry.state.sum)}`)
        lines.push(`${name}_count${serializeLabels(entry.labels)} ${entry.state.count}`)
      }
    }

    return `${lines.join('\n')}\n`
  }
}
