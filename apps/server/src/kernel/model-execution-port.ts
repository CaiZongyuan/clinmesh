import type { JsonChatCompletionInput, JsonChatCompletionsProvider } from '../infrastructure/ai/openai-chat-completions.ts'
import type { OutboxHandlerInput, OutboxHandlerResult } from './outbox-dispatcher.ts'
import { createPortToken } from './unit-of-work.ts'

export const DEFAULT_AI_TIMEOUT_MS = 60_000
export const OUTBOX_LEASE_BUFFER_MS = 5_000

/**
 * Single source of truth for the two-step recommendation / DRG analysis deadline
 * derived from `aiTimeoutMs`.
 */
export function computeRecommendationTimeoutMs(
  aiTimeoutMs: number = DEFAULT_AI_TIMEOUT_MS,
): number {
  return 2 * aiTimeoutMs
}

/**
 * Single source of truth for the Outbox dispatcher lease duration, always exceeding
 * `computeRecommendationTimeoutMs(aiTimeoutMs)` by `OUTBOX_LEASE_BUFFER_MS`.
 */
export function computeOutboxLeaseDurationMs(
  aiTimeoutMs: number = DEFAULT_AI_TIMEOUT_MS,
): number {
  return computeRecommendationTimeoutMs(aiTimeoutMs) + OUTBOX_LEASE_BUFFER_MS
}

/**
 * L0 kernel-owned port token bridging optional model execution & task-recovery
 * primitives provided by L4 `agent-runtime` to lower-layer modules (`hospital-catalog`,
 * `billing`, `inpatient`, `drg-cn`, `outpatient`, `case-simulation`) during Phase 2
 * `link()` without creating upward layer imports or cross-world imports.
 */
export interface KernelModelBoundRuntime {
  readonly model: string
  readonly provider?: JsonChatCompletionsProvider | undefined
  readonly usage?: unknown
  readonly attemptId?: string | undefined
  readonly recordAttempt?: unknown
  readonly [key: string]: unknown
}

export interface PrevisitMultiStepToolDef {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly terminal?: boolean | undefined
}

export interface PrevisitMultiStepToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: unknown
  readonly argumentsError?: string | undefined
}

export type PrevisitMultiStepMessage =
  | { readonly role: 'user'; readonly content: string }
  | {
      readonly role: 'assistant'
      readonly text: string
      readonly toolCalls: readonly PrevisitMultiStepToolCall[]
    }
  | {
      readonly role: 'toolResult'
      readonly toolCallId: string
      readonly toolName: string
      readonly isError: boolean
      readonly content: string
    }

export interface PrevisitMultiStepStepInput {
  readonly stepIndex: number
  readonly instructions: string
  readonly messages: readonly PrevisitMultiStepMessage[]
  readonly tools: readonly PrevisitMultiStepToolDef[]
  readonly signal: AbortSignal
  readonly onTextDelta?: ((delta: string) => void) | undefined
  readonly workspaceId?: string | undefined
  readonly epoch?: string | undefined
  readonly sessionId?: string | undefined
  readonly requestId?: string | undefined
}

export interface PrevisitMultiStepUsage {
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
}

export interface PrevisitMultiStepStepResult {
  readonly model?: string | undefined
  readonly provider?: string | undefined
  readonly text: string
  readonly toolCalls: readonly PrevisitMultiStepToolCall[]
  readonly stopReason: 'stop' | 'toolUse' | 'length' | 'error' | 'aborted'
  readonly usage?: PrevisitMultiStepUsage | undefined
}

export interface PrevisitMultiStepProvider {
  readonly supportsUsageAccounting?: boolean | undefined
  readonly isAvailable?: ((workspaceId: string) => boolean) | undefined
  readonly isRuntimeAdapter?: boolean | undefined
  runStep(input: PrevisitMultiStepStepInput): Promise<PrevisitMultiStepStepResult>
}

export interface PrevisitMultiStepProgressEvent {
  readonly phase: 'thinking' | 'tool' | 'composing'
  readonly step: number
  readonly tool?: string | undefined
}

export interface PrevisitMultiStepToolExecutionResult {
  readonly result: unknown
  readonly error?: boolean | undefined
  readonly terminal?: boolean | undefined
}

export interface PrevisitMultiStepTurnInput {
  readonly taskKey: string
  readonly requestId: string
  readonly instructions: string
  readonly userPayload: string
  readonly tools: readonly PrevisitMultiStepToolDef[]
  readonly executeTool: (name: string, args: unknown) => PrevisitMultiStepToolExecutionResult
  readonly signal: AbortSignal
  readonly maxSteps?: number | undefined
  readonly maxToolCalls?: number | undefined
  readonly onProgress?: ((event: PrevisitMultiStepProgressEvent) => void) | undefined
  readonly onPreview?: ((text: string) => void) | undefined
  readonly validatePreview?: ((text: string) => boolean) | undefined
  readonly validateFinalReply?: ((text: string) => boolean) | undefined
  readonly skills?: readonly string[] | undefined
  readonly workspaceId?: string | undefined
  readonly epoch?: string | undefined
  readonly sessionId?: string | undefined
}

export type PrevisitMultiStepTurnOutcome =
  | {
      readonly status: 'completed'
      readonly reply: string
      readonly stepsUsed: number
      readonly toolCallsUsed: number
      readonly previewEmitted: boolean
      readonly model?: string | undefined
      readonly provider?: string | undefined
      readonly usage?: PrevisitMultiStepUsage | undefined
    }
  | {
      readonly status: 'budget_exhausted' | 'invalid_format' | 'preview_mismatch' | 'unavailable' | 'aborted'
      readonly stepsUsed: number
      readonly toolCallsUsed: number
      readonly previewEmitted: boolean
      readonly reason: string
    }

export interface PrevisitPatientBinding {
  readonly model: string
  execute(input: { phase: 'answer' | 'review' } & Pick<JsonChatCompletionInput, 'systemPrompt' | 'userPayload' | 'jsonSchema'>
    & Required<Pick<JsonChatCompletionInput, 'usageContext' | 'signal' | 'validate'>>): Promise<string>
}

export interface KernelModelExecutionPort {
  /** 每轮固定同一预问诊配置，补答与核验共用。凭据仅保留在运行时。 */
  bindPrevisitPatient?(workspaceId: string): PrevisitPatientBinding | undefined
  executePrevisitTurn?(input: { model: string; agent?: 'patient' | 'assistant'; taskKey: string; requestId: string; instructions: string; payload: string; signal: AbortSignal; invoke: () => Promise<string> }): Promise<string>
  readonly previsitMultiStepProvider?: PrevisitMultiStepProvider | undefined
  executePrevisitMultiStepTurn?(input: PrevisitMultiStepTurnInput): Promise<PrevisitMultiStepTurnOutcome>
  /** Returns whether `model_task_step` has an in-flight/unknown step for `taskId`. */
  hasPendingModelTaskStep(workspaceId: string, taskId: string, epoch?: string): boolean
  /** Returns whether `model_reply_wait` has a pending reply wait for `attemptId`. */
  hasPendingModelReplyWait(
    context: { readonly workspaceId: string; readonly epoch: string },
    attemptId: string,
  ): boolean
  /** Binds the active generation model for a workspace/task (when `agent-runtime` is enabled). */
  bindModel(
    workspaceId: string,
    taskId: string,
    requestedModel: string,
    signal: AbortSignal,
  ): Promise<string>
  /** Defers a model-blocked outbox event onto the task-recovery wait queue. */
  deferOnError(
    event: OutboxHandlerInput,
    error: unknown,
    waitUntil?: 'model-control' | 'runtime-restart',
  ): OutboxHandlerResult | undefined
  /** Creates a `MODEL_METERING_UNAVAILABLE` control error when metering cannot execute. */
  createMeteringUnavailableError(): Error
  /** Returns true when `error` represents an unknown/ambiguous model invocation outcome. */
  isOutcomeUnknown(error: unknown): boolean
  /** Extracts structured model usage control failure metadata from `error` if applicable. */
  usageControlFailure(error: unknown): { readonly code: string; readonly scope?: string; readonly retryAfterMs?: number } | undefined
  /** Optional raw chat completions provider (without step-recovery wrapper). */
  readonly rawChatCompletions?: JsonChatCompletionsProvider | undefined
  /** Optional default LLM provider (recoverable chat completions) for background/simulator tasks. */
  readonly provider?: JsonChatCompletionsProvider | undefined
  /** Alias for `provider` (recoverable chat completions provider). */
  readonly recoverableChatCompletions?: JsonChatCompletionsProvider | undefined
  /** Optional default LLM model name for background/simulator tasks. */
  readonly model?: string | undefined
  readonly recommendationModel?: string | undefined
  readonly investigationModel?: string | undefined
  readonly patientPersonaModel?: string | undefined
  readonly consultationModel?: string | undefined
  readonly aiTimeoutMs?: number | undefined
  createRecommendationSignal?(): AbortSignal
  createGenerationSignal?(timeoutMs?: number): AbortSignal
  registerWaitingReader?(reader: () => number): () => void
  registerPersonaWaitingReader?(reader: (workspaceId: string) => readonly string[]): () => void
  registerPublicationWaitingReader?(reader: (workspaceId: string, epoch: string) => readonly string[]): () => void
  readonly automaticRetries?: ((workspaceId: string) => boolean) | undefined
  readonly canResumeTask?: ((workspaceId: string, taskId: string) => boolean) | undefined
  subscribeModelUsage?(listener: () => void): () => void
  wakePendingModelTasks?(): void
  compactModelUsage?(): void
}

export const KERNEL_MODEL_EXECUTION_PORT = createPortToken<KernelModelExecutionPort>(
  'kernel.model-execution',
  {
    owner: 'kernel',
    description: 'L0 bridge port for optional model execution, metering, and task recovery provided by agent-runtime',
  },
)

export type PrevisitRuntimeLlmTarget =
  | { readonly mode: 'mock'; readonly modelId: string }
  | {
      readonly mode: 'live'
      readonly provider: 'openai-compatible' | 'anthropic' | 'gemini'
      readonly modelId: string
      readonly baseUrl?: string | undefined
      readonly apiKey: string
      readonly timeoutMs: number
      readonly maxResponseBytes: number
      readonly isServerDefault: boolean
    }

export type PrevisitRuntimeVoiceTarget =
  | {
      readonly mode: 'inherit'
      readonly apiKey?: string | undefined
      readonly workspace?: string | undefined
    }
  | { readonly mode: 'mock'; readonly modelId: string }
  | {
      readonly mode: 'custom'
      readonly provider: 'bailian' | 'funasr' | 'cosyvoice' | 'openai-compatible'
      readonly modelId: string
      readonly baseUrl?: string | undefined
      readonly apiKey?: string | undefined
    }

export interface PrevisitServiceModelResolverPort {
  resolveRuntimeLlm(workspaceId: string, capability: 'intake' | 'vision'): PrevisitRuntimeLlmTarget | undefined
  resolveRuntimeVoice(workspaceId: string, capability: 'stt' | 'tts'): PrevisitRuntimeVoiceTarget
}

export const PREVISIT_SERVICE_MODEL_RESOLVER_PORT = createPortToken<PrevisitServiceModelResolverPort>(
  'previsit.service-model-resolver',
  {
    owner: 'previsit',
    description: 'Internal runtime resolver for workspace previsit service models',
  },
)

/**
 * Creates a transparent dynamic proxy whose backing implementation can be
 * attached/rebound during Phase 2 `ModuleHost.link()` and detached on shutdown.
 */
export function createAttachablePort<T extends object>(initial: T): {
  readonly port: T
  attach(next: T): void
  detach(): void
  readonly current: () => T
} {
  let active = initial
  const port = new Proxy({} as T, {
    get(_target, prop) {
      const value: unknown = Reflect.get(active, prop, active)
      return typeof value === 'function' ? value.bind(active) : value
    },
    has(_target, prop) {
      return Reflect.has(active, prop)
    },
    ownKeys() {
      return Reflect.ownKeys(active)
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(active, prop)
      if (desc === undefined) return undefined
      return desc.configurable ? desc : { ...desc, configurable: true }
    },
  })
  return {
    port,
    attach(next: T) {
      active = next
    },
    detach() {
      active = initial
    },
    current: () => active,
  }
}
