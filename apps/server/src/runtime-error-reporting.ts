type RuntimeErrorScope =
  | 'agent-runtime'
  | 'business-clock-pump'
  | 'due-work'
  | 'http'
  | 'inbound-dead-letter-retention'
  | 'inbound-heartbeat-backfill'
  | 'laboratory-service-publication-dispatch'
  | 'model-usage-retention'
  | 'outbox-dispatch'
  | 'patient-brief-dispatch'
  | 'scenario-generation-dispatch'

const safeErrorNames = new Set([
  'AggregateError',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
])

interface RuntimeErrorReportInput {
  correlationId?: string
  error: unknown
  method?: string
  route?: string
  scope: RuntimeErrorScope
}

function errorName(error: unknown): string {
  let name: unknown
  try {
    if (!(error instanceof Error)) return 'UnknownError'
    name = error.name
  } catch {
    return 'UnknownError'
  }
  return typeof name === 'string' && safeErrorNames.has(name) ? name : 'UnknownError'
}

function createRuntimeErrorReport(input: RuntimeErrorReportInput) {
  return {
    ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    error: { name: errorName(input.error) },
    event: 'runtime.error' as const,
    ...(input.method === undefined ? {} : { method: input.method }),
    ...(input.route === undefined ? {} : { route: input.route }),
    scope: input.scope,
    timestamp: new Date().toISOString(),
  }
}

export function reportRuntimeError(input: RuntimeErrorReportInput): void {
  console.error(JSON.stringify(createRuntimeErrorReport(input)))
}
