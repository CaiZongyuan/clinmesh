import type { z } from 'zod'
import type { diseasePackExamCaseSchema, diseasePackExamRiskDeclarationSchema, DiseasePackTriggerNode } from '@clinmesh/contracts/disease-pack'
import type { ClinicalFactCategory } from '@clinmesh/contracts/clinical-fact-ledger'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readDiseasePackDirectory, assembleDiseasePackArtifact } from '../../src/modules/clinical-evidence/index.ts'

export function artifactExamFixture(options: {
  source?: string
  version?: string
  operatorId?: string
  inputCategories?: ClinicalFactCategory[]
  triggerCondition?: DiseasePackTriggerNode
  exitCondition?: DiseasePackTriggerNode
  formulaRef?: boolean
  cases?: readonly z.input<typeof diseasePackExamCaseSchema>[]
  riskFactDeclarations?: readonly z.input<typeof diseasePackExamRiskDeclarationSchema>[]
  emptyNegative?: boolean
  bedsideFact?: boolean
  expectedValue?: number
  missingFacts?: boolean
  missingOperatorExam?: boolean
  expectedUnavailable?: boolean
} = {}) {
  const base = readDiseasePackDirectory(fileURLToPath(new URL('../../disease-packs/familial-hypercholesterolemia', import.meta.url)))
  const source = options.source ?? `function evaluate(json) {
    const input = JSON.parse(json);
    const fact = input.facts.find(f => f.itemCode.code === '13457-7');
    return JSON.stringify(fact ? { kind: 'quantity', unit: 'mmol/L', value: fact.value.normalizedValue.value * 2 } : { kind: 'unavailable', reason: 'insufficient-input' });
  }`
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const operatorId = options.operatorId ?? 'double-ldl'
  const files = new Map<string, Uint8Array>()
  const put = (path: string, value: unknown) => files.set(path, Buffer.from(JSON.stringify(value)))
  put('manifest.json', {
    ...base.manifest,
    id: 'independent-exam',
    version: options.version ?? '1.2.3',
    status: 'draft',
    operators: [{ id: operatorId, version: 1, entryFile: 'operators/double.js', sha256: sha(source), inputCategories: options.inputCategories ?? ['laboratory'], maxInputFacts: 10, outputKind: 'quantity', params: [] }],
  })
  files.set('operators/double.js', Buffer.from(source))
  put('data/clinical.json', { toolPolicy: { allowedTools: [], forbiddenActions: [] }, ...(options.formulaRef ? { formulaRefs: [{ formulaId: operatorId, version: 1 }] } : {}),
    ...(options.exitCondition ? { exitCriteria: [{ id: 'synthetic-exit', descriptionZh: '合成退出条件', condition: options.exitCondition }] } : {}) })
  put('data/recognition-card.json', { recognitionCard: { id: 'independent-card', titleZh: '合成包', summaryZh: '仅用于考卷', escalationGuidanceZh: '合成考卷' } })
  put('data/triggers.json', { triggers: [{ id: 'ldl-trigger', condition: options.triggerCondition ?? { kind: 'fact', category: 'laboratory', itemCodes: ['13457-7'], presence: 'present', requireEligible: true } }] })
  put('data/exam-suite.json', { examSuite: { passThreshold: 0.8, ...(options.riskFactDeclarations === undefined ? {} : { riskFactDeclarations: options.riskFactDeclarations }), cases: options.cases ?? [{
    caseId: 'self-contained-positive', titleZh: '合成 LDL 数值翻倍', ...(options.emptyNegative ? {} : { sourceCaseId: 'not-a-repository-case' }), expectedActive: !options.emptyNegative,
    facts: options.missingFacts || options.emptyNegative ? [] : options.bedsideFact ? [{ category: 'bedside-questionnaire', code: 'synthetic-answer', display: '合成问答' }] : [{ category: 'laboratory', code: '13457-7', display: 'LDL-C', value: 2.6, unit: 'mmol/L' }],
    ...(options.missingOperatorExam ? {} : { operatorChecks: [{ operatorId, operatorVersion: 1, expected: options.expectedUnavailable ? { kind: 'unavailable', reason: 'insufficient-input' } : { kind: 'quantity', unit: 'mmol/L', value: options.expectedValue ?? 5.2 } }] }),
  }] } })
  put('checksums.json', { files: [...files].filter(([path]) => path !== 'manifest.json').map(([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })) })
  return assembleDiseasePackArtifact(files)
}
