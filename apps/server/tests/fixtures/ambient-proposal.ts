import { ambientSourceLocatorSchema } from '@clinmesh/contracts/clinical-proposal'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { CustomMockResponder } from '../../src/infrastructure/agents/byok-provider-resolver.ts'

const quoteSchema = z.object({ value: z.string().min(1), ambientSource: ambientSourceLocatorSchema })

export function ambientProposalResponder(visit: { outpatientCaseId: string; triageObservationId: string }): CustomMockResponder {
  return context => {
    const last = context.messages.findLast(message => message.role !== 'system')
    if (last?.role !== 'user') return fauxAssistantMessage([fauxText('请在病历核对。')])
    const prompt = typeof last.content === 'string' ? last.content
      : last.content.filter(part => part.type === 'text').map(part => part.text).join('')
    const line = prompt.split('\n').find(text => text.startsWith('{"value":'))
    if (!line || !prompt.includes(visit.outpatientCaseId)) throw new Error('缺少本诊次听写引用')
    const quote = quoteSchema.parse(JSON.parse(line))
    const exam = prompt.includes('口述查体 clinicalNote.physicalExamination')
    const entries = [{ fieldPath: exam ? 'clinicalNote.physicalExamination' : 'clinicalNote.presentIllness', operation: 'set', ...quote }]
    const measurement = {
      fieldPath: 'clinicalNote.physicalExamMeasurements[vital-temp]', operation: 'list-add', rowId: 'vital-temp',
      value: { rowId: 'vital-temp', code: 'temperature', label: '体温', value: 36.5, unit: '°C', sourceReference: `Observation/${visit.triageObservationId}` },
    }
    return fauxAssistantMessage([fauxToolCall('clinical_changeset_propose', {
      subjectKind: 'outpatient', subjectId: visit.outpatientCaseId, expectedRev: 0, turnId: 'ambient-e2e',
      proposals: [{ groupKind: 'clinical-note', entries: exam ? entries : [...entries, measurement] }],
    })], { stopReason: 'toolUse' })
  }
}
