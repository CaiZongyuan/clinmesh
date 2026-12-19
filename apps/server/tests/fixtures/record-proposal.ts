import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import type { CustomMockResponder } from '../../src/infrastructure/agents/byok-provider-resolver.ts'

export function recordResponder(visit: { subjectId: string; expectedRev: number; value: string }): CustomMockResponder {
  return context => context.messages.findLast(item => item.role !== 'system')?.role === 'user'
    ? fauxAssistantMessage([fauxToolCall('clinical_changeset_propose', {
      subjectKind: 'outpatient', subjectId: visit.subjectId, expectedRev: visit.expectedRev, turnId: 'chat-record',
      proposals: [{ groupKind: 'clinical-note', entries: [
        { fieldPath: 'clinicalNote.followUp', operation: 'set', value: visit.value },
      ] }],
    })], { stopReason: 'toolUse' })
    : fauxAssistantMessage([fauxText('请核对随访安排。')])
}
