import { expect, it } from 'vitest'
import { ambientModelOutputSchema } from '@clinmesh/contracts/encounter-review'
import { patientPersonaContentSchema } from '@clinmesh/contracts/scenario'
import { inpatientSurgeryRequestReasonGenerationSchema } from '@clinmesh/contracts/inpatient-surgery'
import {
  inpatientDrgAgentGenerationSchema, inpatientDrgAgentVerificationSchema,
  inpatientDrgAgentPostGenerationSchema, inpatientDrgAgentPostVerificationSchema,
  inpatientIntraoperativeGenerationSchema, inpatientIntraoperativeVerificationSchema,
} from '@clinmesh/contracts/inpatient-drg-agent'
import {
  inpatientDrgExplanationGenerationSchema, inpatientDrgExplanationVerificationSchema,
} from '@clinmesh/contracts/inpatient-drg-explanation'
import { strictOutputSchema } from '../src/infrastructure/ai/strict-output.ts'
import { adviceOutputContract, llmAdviceOutputSchema } from '../src/modules/cds/application/outpatient-advice-generator.ts'
import { replyOutputSchema } from '../src/modules/agent-runtime/application/consultation-dialogue-service.ts'
import { agentOutputSchema, serviceAgentOutputSchema } from '../src/modules/case-simulation/application/investigation-service.ts'
import { enrichmentResultSchema } from '../src/modules/hospital-catalog/application/laboratory-service-publisher.ts'
import { jsonSchema as consultation } from '../src/modules/agent-runtime/application/consultation-facts.ts'
import { jsonSchema as intake } from '../src/modules/previsit/turn.ts'
import { replyJsonSchema } from '../src/modules/outpatient/application/previsit-patient.ts'

function checkObjects(node: unknown) {
  if (!node || typeof node !== 'object') return
  if ('type' in node && node.type === 'object') {
    expect(node).toMatchObject({ additionalProperties: false, properties: expect.any(Object) })
    if ('properties' in node && node.properties && typeof node.properties === 'object') {
      expect(node).toHaveProperty('required', Object.keys(node.properties))
    }
  }
  expect(node).not.toHaveProperty('default')
  expect(node).not.toHaveProperty('format', 'uri')
  Object.values(node).forEach(checkObjects)
}

const outputs = {
  llmAdviceOutputSchema, ambientModelOutputSchema, replyOutputSchema, patientPersonaContentSchema,
  agentOutputSchema, serviceAgentOutputSchema, enrichmentResultSchema, inpatientSurgeryRequestReasonGenerationSchema,
  inpatientDrgAgentGenerationSchema, inpatientDrgAgentVerificationSchema,
  inpatientDrgAgentPostGenerationSchema, inpatientDrgAgentPostVerificationSchema,
  inpatientIntraoperativeGenerationSchema, inpatientIntraoperativeVerificationSchema,
  inpatientDrgExplanationGenerationSchema, inpatientDrgExplanationVerificationSchema,
}
for (const [name, schema] of Object.entries({
  ...Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, strictOutputSchema(value)])),
  consultation, intake, replyJsonSchema,
})) {
  it(name + ' 严格输出递归封闭对象并要求所有属性', () => {
    expect(schema).toHaveProperty('type', 'object')
    checkObjects(schema)
  })
}

it('检验可选字段的空值还原为缺省，保留零值', () => {
  const range = { text: '合成', low: 0, high: null }
  const result = serviceAgentOutputSchema.shape.results.element.parse({
    referenceRange: range, code: 'test', interpretation: 'normal', value: false, unit: null,
  })
  expect(result.unit).toBeUndefined()
  expect(result.referenceRange.high).toBeUndefined()
  expect(result.referenceRange.low).toBe(0)
  expect(enrichmentResultSchema.shape.services.element.shape.results.element.parse({
    allowedValues: null, conceptId: 'test', referenceRange: range, valueType: 'quantity',
  }).allowedValues).toBeUndefined()
})

it('缺少患者来源时仍允许提示专病包，原话只能为空', () => {
  const adviceWithoutPatientQuotes = adviceOutputContract([], false).jsonSchema
  checkObjects(adviceWithoutPatientQuotes)
  expect(adviceWithoutPatientQuotes.properties?.quote).toEqual({ type: 'null' })
  expect(adviceWithoutPatientQuotes.properties?.suggestedPackId).toMatchObject({
    anyOf: [{ type: 'string' }, { type: 'null' }],
  })
})

it('排危清单逐项判断，排除和已完成项不得通过候选数组重新进入建议', () => {
  const contract = adviceOutputContract(['a', 'b', 'c', 'd'].map(id => ({ id, kind: 'management' })), true)
  checkObjects(contract.jsonSchema)
  const output = {
    judgment: '待核实', questions: [], missing: [], candidateIds: ['c', 'd'], keyEvidenceIds: [], citedGuidelineIds: [],
    checklist: { a: 'ask', b: 'applicable', c: 'completed', d: 'excluded' },
  }
  expect(contract.parse(output)?.candidateIds).toEqual(['a', 'b'])
  expect(contract.parse({ ...output, checklist: { a: 'ask' } })).toBeUndefined()
  expect(contract.parse({ ...output, checklist: { ...output.checklist, unknown: 'ask' } })).toBeUndefined()
})
