import type { ModelTokenUsage } from '@clinmesh/contracts/model-usage'
import {
  appendModelCallSnapshot, createInitialContextSnapshotsDoc, hydrateModelCallDetail,
  DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS,
} from '../modules/agent-runtime/index.ts'
import { redactPrevisitText } from '../modules/outpatient/index.ts'
import type { PrevisitAiPort } from '../modules/outpatient/ports.ts'

type Snapshot = Parameters<typeof appendModelCallSnapshot>[1]

export function capturePrevisitCall(
  input: Pick<Parameters<PrevisitAiPort['completeJson']>[0], 'onCall'>,
  attempt: Pick<Snapshot, 'provider' | 'model' | 'included' | 'providerUsage'> & {
    started: number
    ended?: number
    usage?: ModelTokenUsage
    contextWindow?: number
    maxTokens?: number
    reply?: string | undefined
    tools?: string[]
  },
) {
  if (!input.onCall) return
  const doc = createInitialContextSnapshotsDoc()
  const now = attempt.ended ?? Date.now()
  const summary = appendModelCallSnapshot(doc, {
    purpose: 'TURN',
    provider: attempt.provider,
    model: redactPrevisitText(attempt.model),
    startedAt: new Date(attempt.started).toISOString(),
    endedAt: new Date(now).toISOString(),
    durationMs: now - attempt.started,
    status: attempt.reply ? 'COMPLETED' : 'ERROR',
    contextWindow: attempt.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens: attempt.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    ttftMs: null, tokensPerSecond: null, simulated: false,
    ...(attempt.providerUsage ? { providerUsage: attempt.providerUsage } : {}),
    included: attempt.included.map(item => ({
      ...item, content: item.kind === 'ASSISTANT_MESSAGE' ? '[未通过校验的输出已隐藏]' : redactPrevisitText(item.content),
    })),
    excluded: [],
    response: attempt.reply ? [{ kind: 'ASSISTANT_MESSAGE', content: redactPrevisitText(attempt.reply) }] : [],
    responseToolNames: attempt.tools ?? [],
  })
  const detail = hydrateModelCallDetail(doc, summary.id)
  if (!detail) return
  const usage = attempt.usage
  if (usage && usage.inputTokens !== null && usage.outputTokens !== null) {
    const cached = usage.cachedInputTokens ?? 0
    detail.usage = {
      source: 'PROVIDER', inputTokens: Math.max(0, usage.inputTokens - cached),
      promptTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      cacheReadTokens: cached, cacheWriteTokens: 0,
      totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
    }
  }
  input.onCall(detail)
}
