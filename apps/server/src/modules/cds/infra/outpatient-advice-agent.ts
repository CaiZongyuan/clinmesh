import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { AssistantEntry, createRegistry, Harness, MemoryStorage, ProviderDoc } from '@earendil-works/pi-durable'
import { ClinMeshProviderRegistry } from '../../../infrastructure/agents/byok-provider-resolver.ts'

/**
 * 通过 pi-durable 无工具受控流执行单轮门诊循证建议生成。
 * 每次调用仅携带已核实的门诊临床事实与本地离线指南条款，不暴露患者标识、病例真值或写操作工具。
 */
export async function runOutpatientAdviceTurn(input: {
  instructions: string
  payloadText: string
  requestId: string
  model?: string | undefined
  signal: AbortSignal
  invoke: () => Promise<string>
}): Promise<{ text: string; model: string } | undefined> {
  const providers = new ClinMeshProviderRegistry()
  const config = providers.resolveTurnConfig('assistant', undefined, {
    injectedInvocation: input.invoke,
    ...(input.model === undefined ? {} : { defaultModelOverride: input.model }),
  })
  if (!config?.isInjected) return undefined
  const context = withAbortSignal(input.signal, BACKGROUND_CONTEXT)
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: providers.models, registry: createRegistry(), settings: { retry: { maxRetries: 0 } } },
    context,
  )
  try {
    const conversation = await harness.root(context, {
      agent: {
        model: { provider: config.internalProviderId, modelId: config.modelId },
        tools: [],
        instructions: input.instructions,
      },
    })
    const sessionId = await conversation.commit(
      async tx => (await tx.doc(ProviderDoc, conversation.id)).sessionId,
      context,
    )
    const token = providers.bindTurn(sessionId, config)
    try {
      const submission = await conversation.submit(
        { type: 'input', requestId: input.requestId, content: input.payloadText },
        context,
      )
      const settled = await submission.wait(context)
      if (settled.status !== 'done' || settled.type !== 'input') return undefined
      const entry = await conversation.commit(tx => tx.entry(AssistantEntry, settled.answer), context)
      const message = entry?.model?.[0]
      if (message?.role === 'assistant' && message.stopReason === 'stop') {
        const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('')
        return { text, model: config.modelId }
      }
      return undefined
    } finally {
      providers.releaseTurn(sessionId, token)
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
}
