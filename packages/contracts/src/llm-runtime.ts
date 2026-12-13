import { z } from 'zod'

export const LLM_RUNTIME_HEADERS = {
  mode: 'x-clinmesh-llm-mode',
  provider: 'x-clinmesh-llm-provider',
  localProvider: 'x-clinmesh-llm-local-provider',
  baseUrl: 'x-clinmesh-llm-base-url',
  modelId: 'x-clinmesh-llm-model',
  apiKey: 'x-clinmesh-llm-api-key',
  reasoningEffort: 'x-clinmesh-llm-reasoning',
  thinkingMode: 'x-clinmesh-llm-thinking-mode',
} as const

export const llmProviderKindSchema = z.enum([
  'openai-compatible',
  'anthropic',
  'gemini',
  'mock',
])
export type LlmProviderKind = z.infer<typeof llmProviderKindSchema>

export const llmModeSchema = z.enum(['live', 'mock', 'local'])
export type LlmMode = z.infer<typeof llmModeSchema>

export const llmReasoningEffortSchema = z.enum([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
export type LlmReasoningEffort = z.infer<typeof llmReasoningEffortSchema>

export const llmThinkingModeSchema = z.enum(['auto', 'adaptive', 'budget'])
export type LlmThinkingMode = z.infer<typeof llmThinkingModeSchema>
