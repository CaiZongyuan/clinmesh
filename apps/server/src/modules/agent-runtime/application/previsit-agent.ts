import { defineDoc, defineExtension, defineTool, ProviderDoc, type Conversation, type ConversationId, type Harness } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { z } from 'zod'
import type { KernelModelExecutionPort } from '../../../kernel/index.ts'
import { LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/llm-runtime'
import type { ClinMeshProviderRegistry } from '../../../infrastructure/agents/byok-provider-resolver.ts'

const index = defineDoc<{ tasks: Record<string, ConversationId> }>({
  kind: 'clinmesh.previsit_index', version: 1, scope: 'session', initial: () => ({ tasks: {} }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
})

// 单次工具调用把本轮事实与回复作为一个候选批次交还给患者命令。工具自身没有数据库写权限。
const resultTool = (name: string, description: string) => defineTool({
  name, description,
  callers: ['model'],
  parameters: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false } as const,
  execute: async args => ({
    output: [{ type: 'text', text: z.strictObject({ result: z.string() }).parse(args).result }],
    control: { terminate: true },
  }),
})
const draft = resultTool('submit_ambient_draft', '提交带逐字段出处的门诊病历待确认建议')
const consultationFacts = resultTool('submit_consultation_facts', '提交逐项引用患者原话的诊中事实与更正')
export const ambientExtension = defineExtension({ name: 'clinmesh-ambient', tools: [draft, consultationFacts] })
const submit = resultTool('submit_previsit_turn', '提交当前任务的患者原话事实、更正和本轮回复')
const answer = resultTool('answer_as_patient', '只返回本人的口语回答与是否说完，不修改就诊事实')
export const patientPrevisitExtension = defineExtension({ name: 'clinmesh-previsit-patient', tools: [answer] })
export const previsitExtension = defineExtension({ name: 'clinmesh-previsit', tools: [submit] })

type Execute = NonNullable<KernelModelExecutionPort['executePrevisitTurn']>

export type AmbientTurn = Omit<Parameters<Execute>[0], 'agent' | 'taskKey'> & { agent: 'ambient'; model: string; collectFacts?: boolean }

export async function runStructuredTurn(harness: Harness, providers: ClinMeshProviderRegistry,
  providerId: (conversation: Conversation) => Promise<string>, input: Parameters<Execute>[0] | AmbientTurn) {
  const { requestId, signal } = input
  const patient = input.agent === 'patient'
  const ambient = input.agent === 'ambient'
  const taskKey = ambient ? undefined : patient ? 'patient:' + input.taskKey : input.taskKey
  const tool = ambient ? input.collectFacts ? consultationFacts : draft : patient ? answer : submit
  const agent = { extensions: [ambient ? ambientExtension : patient ? patientPrevisitExtension : previsitExtension], tools: [tool] }
  const ctx = BACKGROUND_CONTEXT
  const current = taskKey && (await harness.snapshot(index, ctx))?.tasks[taskKey]
  const conversation = current ? await harness.conversation(current, ctx) : await harness.createConversation({
    ownership: { kind: 'ownerless' },
    agent,
    init: async (tx, id) => {
      if (taskKey) {
        const doc = await tx.doc(index)
        if (doc.tasks[taskKey]) throw new Error('该预问诊任务已有会话')
        doc.tasks[taskKey] = id
      }
      await tx.doc(ProviderDoc, id)
    },
  }, ctx)
  if (!conversation) throw new Error('结构化任务会话不可恢复')
  const providerSessionId = await providerId(conversation)
  let pending: Promise<string> | undefined
  const config = providers.resolveTurnConfig(ambient ? 'assistant' : 'patient', ambient ? { [LLM_RUNTIME_HEADERS.modelId]: input.model } : {
    [LLM_RUNTIME_HEADERS.modelId]: 'gpt-5.6-luna',
    [LLM_RUNTIME_HEADERS.reasoningEffort]: 'medium',
  }, { injectedInvocation: () => pending ??= input.invoke() })
  if (!config?.isInjected) throw new Error('结构化任务模型未绑定')
  const token = providers.bindTurn(providerSessionId, { ...config, injectedTool: { name: tool.name, id: requestId } })
  const abort = () => { void conversation.abort(ctx).catch(() => undefined) }
  try {
    await conversation.configure({
      model: { provider: config.internalProviderId, modelId: config.modelId },
      thinkingLevel: config.thinkingLevel, instructions: input.instructions,
      ...agent,
    }, ctx)
    signal.throwIfAborted()
    const submission = await conversation.submit({ type: 'input', content: input.payload, requestId, whenBusy: 'reject' }, ctx)
    providers.associateSubmission(providerSessionId, token, submission.id)
    providers.selectBindingForSubmissions(providerSessionId, [submission.id])
    signal.addEventListener('abort', abort, { once: true })
    const settled = await submission.wait(withAbortSignal(signal, ctx))
    if (settled.status !== 'done') throw new Error('结构化任务工具执行中断')
    const page = await conversation.entries({ order: 'descending' }, 4, undefined, ctx)
    for (const entry of page.items) {
      const message = entry.model?.[0]
      if (message?.role === 'toolResult' && message.toolCallId === requestId && !message.isError) {
        const part = message.content.find(item => item.type === 'text')
        if (part) return part.text
      }
    }
    throw new Error('缺少本轮结构化结果')
  } finally {
    signal.removeEventListener('abort', abort)
    providers.releaseTurn(providerSessionId, token)
  }
}
