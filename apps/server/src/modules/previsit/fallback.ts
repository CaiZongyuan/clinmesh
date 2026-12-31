import { previsitTurnSchema } from '@clinmesh/contracts/previsit-turn'
import { z } from 'zod'
import { ChatCompletionRequestControlError, ChatCompletionsError } from '../../infrastructure/ai/openai-chat-completions.ts'

const fieldSchema = previsitTurnSchema.keyof().or(z.enum(['clues', 'collections']))
const budgetReasonSchema = z.enum(['step_budget_before_terminal', 'step_budget_exceeded', 'tool_call_budget_exceeded'])
export const fallbackReasonSchema = z.strictObject({
  category: z.enum(['unconfigured', 'http', 'timeout', 'cancelled', 'connection', 'transport', 'control', 'schema',
    'invalid-json', 'invalid-response', 'empty', 'size-limit', 'provider', 'agent']),
  budget: z.strictObject({
    reason: budgetReasonSchema,
    stepsUsed: z.int().nonnegative(),
    toolCallsUsed: z.int().nonnegative(),
  }).optional(),
  httpStatus: z.int().min(100).max(599).optional(),
  field: fieldSchema.optional(),
  index: z.int().nonnegative().optional(),
  issue: z.enum(z.ZodIssueCode).optional(),
})
export type FallbackReason = z.infer<typeof fallbackReasonSchema>

export function budgetFailure({ reason, stepsUsed, toolCallsUsed }: {
  reason: string; stepsUsed: number; toolCallsUsed: number
}): FallbackReason {
  const code = budgetReasonSchema.safeParse(reason)
  return { category: 'agent', ...(code.success && { budget: { reason: code.data, stepsUsed, toolCallsUsed } }) }
}

// 错误消息、未知属性名和模型返回值均不可信，只保留合同中的固定字段及数组下标。
export function schemaFailure(error: z.ZodError): FallbackReason {
  const issue = error.issues[0]!
  const field = fieldSchema.safeParse(issue.path[0])
  const index = issue.path[1]
  return {
    category: 'schema', ...(field.success && { field: field.data }),
    ...(typeof index === 'number' && { index }), issue: issue.code,
  }
}

export function failureReason(error: unknown, signal: AbortSignal): FallbackReason {
  if (signal.aborted) return { category: signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled' }
  if (error instanceof ChatCompletionRequestControlError) return { category: 'control' }
  if (error instanceof ChatCompletionsError) {
    if (error.httpStatus) return { category: 'http', httpStatus: error.httpStatus }
    switch (error.code) {
      case 'AI_TIMEOUT': return { category: error.cancelled ? 'cancelled' : 'timeout' }
      case 'AI_REQUEST_FAILED': {
        const cause = error.cause
        const socket = cause instanceof Error && cause.cause ? cause.cause : cause
        if (socket instanceof Error && 'code' in socket && typeof socket.code === 'string'
          && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
            'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(socket.code)) return { category: 'connection' }
        return { category: 'transport' }
      }
      case 'AI_REQUEST_TOO_LARGE':
      case 'AI_RESPONSE_TOO_LARGE': return { category: 'size-limit' }
      case 'AI_RESPONSE_INVALID': {
        const code = error.validationIssues?.[0]?.code
        if (code === 'empty_result') return { category: 'empty' }
        if (code === 'invalid_json') return { category: 'invalid-json' }
        return { category: 'invalid-response' }
      }
    }
  }
  if (error instanceof Error && error.name === 'AbortError') return { category: 'cancelled' }
  if (error instanceof Error && error.name === 'TimeoutError') return { category: 'timeout' }
  return { category: 'provider' }
}

export function transient(reason: FallbackReason) {
  return reason.category === 'timeout' || reason.category === 'connection'
    || (reason.category === 'http' && [408, 500, 502, 503, 504].includes(reason.httpStatus ?? 0))
}
