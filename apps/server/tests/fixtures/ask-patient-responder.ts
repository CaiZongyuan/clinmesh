import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import type { CustomMockResponder } from '../../src/infrastructure/agents/byok-provider-resolver.ts'

export const askPatientResponder: CustomMockResponder = context =>
  context.messages.findLast(item => item.role !== 'system')?.role === 'user'
    ? fauxAssistantMessage([fauxToolCall('ask_patient', { message: '什么时候会晕？' }, { id: 'ask-1' })], { stopReason: 'toolUse' })
    : fauxAssistantMessage([fauxText('已询问。')])
