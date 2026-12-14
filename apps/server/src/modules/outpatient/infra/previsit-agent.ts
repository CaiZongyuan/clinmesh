import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { AssistantEntry, createRegistry, Harness, MemoryStorage, ProviderDoc } from '@earendil-works/pi-durable'
import { ClinMeshProviderRegistry } from '../../../infrastructure/agents/byok-provider-resolver.ts'

// The audited intake turns are the session's durable memory. Rehydrate just
// that transcript for one generation, with no staff registry, tools or persona.
export async function runIntakeTurn(input: {
  instructions: string; transcript: string; requestId: string; signal: AbortSignal; invoke: () => Promise<string>
}) {
  const providers = new ClinMeshProviderRegistry()
  const config = providers.resolveTurnConfig('patient', undefined, { injectedInvocation: input.invoke })
  if (!config?.isInjected) return
  const context = withAbortSignal(input.signal, BACKGROUND_CONTEXT)
  const harness = await Harness.open(new MemoryStorage(), { models: providers.models, registry: createRegistry(), settings: { retry: { maxRetries: 0 } } }, context)
  try {
    const conversation = await harness.root(context, { agent: {
      model: { provider: config.internalProviderId, modelId: config.modelId }, tools: [], instructions: input.instructions,
    } })
    const id = await conversation.commit(async tx => (await tx.doc(ProviderDoc, conversation.id)).sessionId, context)
    const token = providers.bindTurn(id, config)
    try {
      const submission = await conversation.submit({ type: 'input', requestId: input.requestId, content: input.transcript }, context)
      const settled = await submission.wait(context)
      if (settled.status !== 'done' || settled.type !== 'input') return
      const entry = await conversation.commit(tx => tx.entry(AssistantEntry, settled.answer), context)
      const message = entry?.model?.[0]
      if (message?.role === 'assistant' && message.stopReason === 'stop') {
        return message.content.filter(part => part.type === 'text').map(part => part.text).join('')
      }
    } finally {
      providers.releaseTurn(id, token)
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
}
