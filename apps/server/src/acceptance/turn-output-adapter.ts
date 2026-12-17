/**
 * 预问诊每轮输出与患者通道 HTTP 适配层（单点集中维护）。
 *
 * 依据父 spec #1035 决策 12（R5-9）：
 *   1. 回应文字（replyText）
 *   2. 下一问指向的缺口（nextTarget）
 *   3. 回复引导 0–3 条（replyGuides）
 *   4. 呈现卡片或位置示意（card）
 *   5. 事实的新增与更正（由 T07 VisitFacts 独立持久化读取）
 *   6. 需现场处理标记（urgentInPerson）与收束标记（wrapUp）
 *
 * T09（预问诊智能体每轮输出合同）与 T11 并行开发；待 T09 合入集成分支后，
 * 只需在本文件内对齐 T09 最终定稿的 HTTP 响应字段名与请求体扩展字段，
 * 比对器（comparator.ts）与运行器主流程（runner.ts / driver.ts）无需改动。
 */

import { z } from 'zod'
import {
  LLM_RUNTIME_HEADERS,
  type LlmMode,
  type LlmProviderKind,
  type LlmReasoningEffort,
} from '@clinmesh/contracts/agent-sessions'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'
import type { VisitFact, VisitFacts } from '@clinmesh/contracts/visit-facts'
import {
  cardTypeSchema,
  type CardType,
  type CaseSetup,
  type VisiblePrescription,
  type VisibleResult,
} from './schema.ts'

export const DEFAULT_PREVISIT_TASK_HTTP_PATH = '/api/patient-channel/previsit/task'

export interface AcceptanceModelConfig {
  readonly mode: LlmMode
  readonly modelId: string
  readonly reasoningEffort: LlmReasoningEffort
  readonly provider?: LlmProviderKind | undefined
  readonly localProviderId?: string | undefined
  readonly baseUrl?: string | undefined
}

export interface NormalizedPrevisitCardItem {
  readonly refId: string
  readonly fields: Readonly<Record<string, string | number | boolean | null>>
}

export interface NormalizedPrevisitCard {
  readonly type: CardType
  readonly title?: string | undefined
  readonly refs: readonly string[]
  readonly items?: readonly NormalizedPrevisitCardItem[] | undefined
}

export interface NormalizedPatientQuestion {
  readonly turn: number
  readonly text: string
}

export interface NormalizedPrevisitTurnOutput {
  readonly turn: number
  readonly replyText: string
  readonly nextTarget: string | null
  readonly replyGuides: readonly string[]
  readonly card: NormalizedPrevisitCard | null
  readonly intents: readonly string[]
  readonly patientQuestions: readonly NormalizedPatientQuestion[]
  readonly urgentInPerson: boolean
  readonly wrapUp: boolean
  readonly wrapUpReason?: string | null | undefined
  readonly modelUnavailable: boolean
  readonly raw: unknown
}

export interface NormalizedVisibleRecords {
  readonly prescriptions: ReadonlyMap<string, VisiblePrescription>
  readonly results: ReadonlyMap<string, VisibleResult>
  readonly documents: ReadonlyMap<string, { readonly id: string; readonly title?: string | undefined; readonly doc?: string | undefined }>
}

export interface NormalizedAttachment {
  readonly doc?: string | undefined
  readonly documentId?: string | undefined
  readonly status: string
}

export interface NormalizedMaterialClue {
  readonly doc?: string | undefined
  readonly title?: string | undefined
  readonly uploaded: boolean
}

export interface NormalizedHandoff {
  readonly version: number
  readonly method: 'patient' | 'reception'
  readonly reviewed: boolean
  readonly handedAt: string
  readonly messages: readonly {
    readonly sessionId: string
    readonly turn: number
    readonly text: string
    readonly at: string
  }[]
  readonly unasked: readonly string[]
  readonly questions: readonly string[]
  readonly departmentMismatch?: string | undefined
  readonly priority?: { readonly at: string; readonly quote: string } | undefined
  readonly intents?: readonly string[] | undefined
  readonly questionTurns?: readonly number[] | undefined
}

export interface NormalizedPrevisitRunObservation {
  readonly turns: readonly NormalizedPrevisitTurnOutput[]
  readonly patientUtterances: ReadonlyMap<number, string>
  readonly documentFindings: ReadonlyMap<string, string>
  readonly visitFacts: VisitFacts
  readonly factHistory?: readonly VisitFact[] | undefined
  readonly handoff?: NormalizedHandoff | undefined
  readonly attachments: readonly NormalizedAttachment[]
  readonly materials: readonly NormalizedMaterialClue[]
  readonly visibleRecords: NormalizedVisibleRecords
}

/**
 * 依据仓库现行 LLM_RUNTIME_HEADERS 模型配置合同构造请求头；
 * 绝不读取 `.env` 或任何密钥文件。
 */
export function buildModelConfigHeaders(config: AcceptanceModelConfig): Record<string, string> {
  return {
    [LLM_RUNTIME_HEADERS.mode]: config.mode,
    [LLM_RUNTIME_HEADERS.modelId]: config.modelId,
    [LLM_RUNTIME_HEADERS.reasoningEffort]: config.reasoningEffort,
    ...(config.provider !== undefined ? { [LLM_RUNTIME_HEADERS.provider]: config.provider } : {}),
    ...(config.localProviderId !== undefined ? { [LLM_RUNTIME_HEADERS.localProvider]: config.localProviderId } : {}),
    ...(config.baseUrl !== undefined ? { [LLM_RUNTIME_HEADERS.baseUrl]: config.baseUrl } : {}),
  }
}

export function buildPrevisitMessageRequestBody(input: {
  readonly revision: number
  readonly text: string
}): { readonly action: 'message'; readonly revision: number; readonly text: string } {
  return {
    action: 'message',
    revision: input.revision,
    text: input.text,
  }
}

const rawCardItemSchema = z.object({
  refId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
}).passthrough()

const rawCardSchema = z.object({
  type: cardTypeSchema,
  title: z.string().optional(),
  refs: z.array(z.string().min(1)).optional(),
  refIds: z.array(z.string().min(1)).optional(),
  recordIds: z.array(z.string().min(1)).optional(),
  items: z.array(rawCardItemSchema).optional(),
}).passthrough()

const rawQuestionSchema = z.union([
  z.string().min(1),
  z.object({
    turn: z.int().positive().optional(),
    text: z.string().min(1).optional(),
    question: z.string().min(1).optional(),
  }).passthrough(),
])

const rawTurnPayloadSchema = z.object({
  replyText: z.string().optional(),
  reply: z.string().optional(),
  assistantText: z.string().optional(),
  message: z.string().optional(),
  nextTarget: z.string().nullable().optional(),
  nextGap: z.string().nullable().optional(),
  nextQuestionTarget: z.string().nullable().optional(),
  replyGuides: z.array(z.string()).optional(),
  guides: z.array(z.string()).optional(),
  suggestions: z.array(z.string()).optional(),
  card: rawCardSchema.nullable().optional(),
  presentationCard: rawCardSchema.nullable().optional(),
  intents: z.array(z.string()).optional(),
  patientQuestions: z.array(rawQuestionSchema).optional(),
  questions: z.array(rawQuestionSchema).optional(),
  urgentInPerson: z.boolean().optional(),
  needsInPersonCare: z.boolean().optional(),
  urgent: z.boolean().optional(),
  wrapUp: z.boolean().optional(),
  shouldWrapUp: z.boolean().optional(),
  conclude: z.boolean().optional(),
  wrapUpReason: z.string().nullable().optional(),
  modelUnavailable: z.boolean().optional(),
  degraded: z.boolean().optional(),
}).passthrough()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unwrapTurnPayload(rawResponse: unknown): Record<string, unknown> {
  if (!isRecord(rawResponse)) return {}
  for (const key of ['turnOutput', 'agentTurn', 'assistantTurn', 'latestTurn', 'opening'] as const) {
    const nested = rawResponse[key]
    if (isRecord(nested)) return nested
  }
  return rawResponse
}

function normalizeCard(rawCard: z.infer<typeof rawCardSchema> | null | undefined): NormalizedPrevisitCard | null {
  if (!rawCard) return null
  const refs = rawCard.refs ?? rawCard.refIds ?? rawCard.recordIds ?? []
  const items: NormalizedPrevisitCardItem[] | undefined = rawCard.items?.map(item => {
    const refId = item.refId ?? item.id ?? ''
    if (item.fields) return { refId, fields: item.fields }
    const derived: Record<string, string | number | boolean | null> = {}
    for (const [key, val] of Object.entries(item)) {
      if (key === 'refId' || key === 'id') continue
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
        derived[key] = val
      }
    }
    return { refId, fields: derived }
  }).filter(item => item.refId.length > 0)

  return {
    type: rawCard.type,
    ...(rawCard.title !== undefined ? { title: rawCard.title } : {}),
    refs,
    ...(items && items.length > 0 ? { items } : {}),
  }
}

export function adaptPrevisitTurnOutput(rawResponse: unknown, turn: number): NormalizedPrevisitTurnOutput {
  const candidate = unwrapTurnPayload(rawResponse)
  const parsed = rawTurnPayloadSchema.safeParse(candidate)
  if (!parsed.success) {
    return {
      turn,
      replyText: '',
      nextTarget: null,
      replyGuides: [],
      card: null,
      intents: [],
      patientQuestions: [],
      urgentInPerson: false,
      wrapUp: false,
      modelUnavailable: false,
      raw: rawResponse,
    }
  }

  const data = parsed.data
  const replyText = data.replyText ?? data.reply ?? data.assistantText ?? data.message ?? ''
  const nextTarget = data.nextTarget ?? data.nextGap ?? data.nextQuestionTarget ?? null
  const replyGuides = data.replyGuides ?? data.guides ?? data.suggestions ?? []
  const card = normalizeCard(data.card ?? data.presentationCard)
  const intents = data.intents ?? []
  const rawQuestions = data.patientQuestions ?? data.questions ?? []
  const patientQuestions: NormalizedPatientQuestion[] = rawQuestions.flatMap(item => {
    if (typeof item === 'string') return [{ turn, text: item }]
    const text = item.text ?? item.question
    if (!text) return []
    return [{ turn: item.turn ?? turn, text }]
  })

  return {
    turn,
    replyText,
    nextTarget: nextTarget !== null && nextTarget.trim().length > 0 ? nextTarget.trim() : null,
    replyGuides,
    card,
    intents,
    patientQuestions,
    urgentInPerson: Boolean(data.urgentInPerson ?? data.needsInPersonCare ?? data.urgent),
    wrapUp: Boolean(data.wrapUp ?? data.shouldWrapUp ?? data.conclude),
    ...(data.wrapUpReason !== undefined ? { wrapUpReason: data.wrapUpReason } : {}),
    modelUnavailable: Boolean(data.modelUnavailable ?? data.degraded),
    raw: rawResponse,
  }
}

export function adaptPrevisitHandoff(
  handoff: PrevisitHandoff | undefined,
  extra?: {
    readonly intents?: readonly string[] | undefined
    readonly questionTurns?: readonly number[] | undefined
  },
): NormalizedHandoff | undefined {
  if (!handoff) return undefined
  return {
    version: handoff.version,
    method: handoff.method,
    reviewed: handoff.reviewed,
    handedAt: handoff.handedAt,
    messages: handoff.messages,
    unasked: handoff.unasked,
    questions: handoff.questions,
    ...(handoff.departmentMismatch !== undefined ? { departmentMismatch: handoff.departmentMismatch } : {}),
    ...(handoff.priority !== undefined ? { priority: handoff.priority } : {}),
    ...(extra?.intents !== undefined ? { intents: extra.intents } : {}),
    ...(extra?.questionTurns !== undefined ? { questionTurns: extra.questionTurns } : {}),
  }
}

export function buildVisibleRecordsFromSetup(
  setup: CaseSetup | undefined,
  uploadedDocuments: readonly { readonly id: string; readonly title?: string | undefined; readonly doc?: string | undefined }[] = [],
): NormalizedVisibleRecords {
  return {
    prescriptions: new Map((setup?.visible?.prescriptions ?? []).map(item => [item.id, item])),
    results: new Map((setup?.visible?.results ?? []).map(item => [item.id, item])),
    documents: new Map(uploadedDocuments.map(item => [item.id, item])),
  }
}
