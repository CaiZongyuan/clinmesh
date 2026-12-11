import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clinicalFactSchema,
  clinicalFactLedgerSchema,
  type ClinicalFact,
} from '@clinmesh/contracts/clinical-fact-ledger'
import * as packCore from '@clinmesh/core/disease-pack'
import { canonicalStateHash } from '../src/infrastructure/sqlite/database.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT, createDiseasePackDeclarationReadPort, DiseasePackRegistry } from '../src/modules/clinical-evidence/index.ts'
import type { DiseasePackDeclarationScope } from '../src/modules/clinical-evidence/ports.ts'
import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import { diseasePackTriggerCandidateSchema } from '@clinmesh/contracts/disease-pack-declarations'
import { diseasePackTriggerNodeSchema, type DiseasePackTriggerNode } from '@clinmesh/contracts/disease-pack'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const AS_OF = '2026-12-11T04:00:00.000Z'

function fact(overrides: Partial<ClinicalFact> = {}): ClinicalFact {
  return clinicalFactSchema.parse({
    factId: 'synthetic-chest-pain', category: 'diagnosis',
    itemCode: { code: 'R07.4', display: '合成胸痛', system: 'urn:synthetic' },
    value: { normalizedValue: null, rawText: '胸痛' },
    method: null, specimenOrSite: null, orderedAt: null,
    effectiveAt: '2026-12-11T03:00:00.000Z', reportedAt: '2026-12-11T03:00:00.000Z', ingestedAt: '2026-12-11T03:00:00.000Z',
    provenance: { recordId: 'synthetic-condition', recordType: 'Condition', recordVersion: '1', sourceSystemId: 'synthetic' },
    institutionScope: 'local', recordStatus: 'final', presence: 'present',
    relation: { supersedesFactId: null, supersededByFactId: null }, verificationStatus: 'confirmed',
    mappingVersion: 'synthetic-v1', qualityFlags: [], suspiciousReasons: [], conflictingFactIds: [],
    requiresRecheckPrompt: false, validityDays: null, isExpiredAtAsOf: false,
    clinicianVerification: { verified: false, verifiedAt: null, verifiedByActorId: null, verifiedByPractitionerId: null, note: null },
    eligibleForScoringAndRedLine: true, ineligibleReasons: [], ...overrides,
  })
}

function ledger(facts: ClinicalFact[], asOf = AS_OF) {
  return clinicalFactLedgerSchema.parse({
    trace: { evaluatedAsOf: asOf, hospitalId: 'synthetic', mappingVersion: 'synthetic-v1' },
    patientId: 'synthetic-patient', subjectId: 'synthetic-visit', subjectKind: 'outpatient', includeSuperseded: true, facts,
    summary: { totalFacts: facts.length, eligibleCount: 0, suspiciousCount: 0, conflictCount: 0, externalUnverifiedCount: 0,
      verifiedExternalCount: 0, expiredCount: 0, supersededCount: 0, notAskedCount: 0, unknownCount: 0 },
  })
}

function syntheticPack(id: string, code: string, condition?: DiseasePackTriggerNode, version = '1.0.0') {
  return {
    manifest: { formatVersion: 2, id, version, publisher: 'synthetic', signingKeyId: null,
      platformVersionRange: '>=0.1.0', operators: [], dependencies: [], terminologyDependencies: [], referenceDataDependencies: [],
      packType: 'recognition', specialty: 'general', status: 'active', supportedTasks: ['recognition'], titleZh: '纯合成识别包', titleEn: 'Synthetic Pack' },
    formulaRefs: [], inapplicablePopulations: [],
    examSuite: { cases: [{ caseId: 'synthetic-positive', titleZh: '纯合成正例', expectedActive: true }], passThreshold: 1 },
    recognitionCard: { id: 'synthetic-card', titleZh: '合成识别', summaryZh: '仅供测试', differentialPackIds: [], escalationGuidanceZh: '人工核对' },
    toolPolicy: { allowedTools: [], forbiddenActions: [] },
    triggers: [{ id: 'synthetic-trigger', anchors: [{ conceptCodes: [code] }], condition: condition ?? {
      kind: 'fact', itemCodes: [code], presence: 'present', requireEligible: true,
    } }],
  }
}

describe('W5-4a 确定性候选声明查询', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  async function boot() {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w5-4a-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const model = vi.fn(async () => { throw new Error('候选查询不能调用模型') })
    const runtime = await createTestClinMeshRuntime({
      databasePath: join(directory, 'runtime.sqlite'), migrationMode: 'apply',
      authBaseUrl: 'http://localhost', trustedOrigins: ['http://localhost'],
      authSecret: randomUUID() + randomUUID(), cursorSecret: randomUUID() + randomUUID(), demoPassword: randomUUID(),
      skipStartupExamVerification: true, chatCompletionsProvider: { completeJson: model },
    })
    cleanups.push(() => runtime.close())
    const scope = runtime.database.driver.prepare('SELECT workspace_id, epoch FROM scenario_run WHERE status = ? LIMIT 1').get('active') as { workspace_id: string; epoch: string }
    const context = { workspaceId: scope.workspace_id, epoch: scope.epoch }
    return { runtime, model, context, port: runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT) }
  }

  it('实际运行时只精评命中包，返回版本、事实依据与适用结果，读取没有权威写入或模型调用', async () => {
    const { runtime, model, context, port } = await boot()
    const evaluate = vi.spyOn(packCore, 'evaluatePackActivation')
    const before = canonicalStateHash(runtime.database)
    const changes = runtime.database.driver.prepare('SELECT total_changes() AS count').get()
    const result = port.findTriggerCandidates({ context, scope: { kind: 'hospital' }, ledger: ledger([fact()]) })
    expect(result).toMatchObject([{
      packId: 'coronary-cad', version: '2026-12-10.r3',
      contentHash: runtime.diseasePacks.registry.getEffective('coronary-cad').contentHash,
      matchedTriggerIds: ['acute-chest-pain-workup'],
      evaluation: { status: 'applicable', matchedTriggerIds: ['acute-chest-pain-workup'],
        basedOnFactVersions: [{ factId: 'synthetic-chest-pain', recordId: 'synthetic-condition', recordVersion: '1' }] },
    }])
    expect(evaluate).toHaveBeenCalledTimes(1)
    expect(runtime.database.driver.prepare('SELECT total_changes() AS count').get()).toEqual(changes)
    expect(canonicalStateHash(runtime.database)).toBe(before)
    expect(model).not.toHaveBeenCalled()
    const textCandidate = port.findTriggerCandidates({ context, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' })
    expect(textCandidate[0]?.evaluation.evaluatedAsOf).toBe(runtime.workflow.businessClock.now(context))
    expect(port.findTriggerCandidates({ context, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' })).toEqual(textCandidate)
    expect(runtime.database.driver.prepare('SELECT total_changes() AS count').get()).toEqual(changes)
    expect(model).not.toHaveBeenCalled()
  })

  it('两个科室和工作区快照独立，范围停用及换版后不保留旧候选，未命中包增加不增加精评次数', async () => {
    const { runtime, context } = await boot()
    const registry = runtime.diseasePacks.registry
    registry.registerRawPack(syntheticPack('synthetic-card', 'SYN-CARD'))
    registry.registerRawPack(syntheticPack('synthetic-general', 'SYN-GENERAL'))
    let cardVersion = '1.0.0'
    let enabled = true
    const scopeProvider = (ctx: typeof context, scope: DiseasePackDeclarationScope) => {
      if (!enabled || ctx.workspaceId !== context.workspaceId || ctx.epoch !== context.epoch) return []
      const unrelated = registry.listEffective().filter(entry => entry.pack.manifest.id.startsWith('synthetic-unmatched-'))
      return scope.kind === 'department' && scope.departmentCode === 'CARD'
        ? [registry.getEffective('synthetic-card', cardVersion), ...unrelated]
        : [registry.getEffective('synthetic-general'), ...unrelated]
    }
    const port = createDiseasePackDeclarationReadPort({ registry, listEnabledEffectivePacks: scopeProvider })
    const evaluate = vi.spyOn(packCore, 'evaluatePackActivation')
    const query = { context, scope: { kind: 'department' as const, departmentCode: 'CARD' }, ledger: ledger([fact({ itemCode: { code: 'SYN-CARD', display: '合成', system: 'urn:synthetic' } })]) }
    const old = port.findTriggerCandidates(query)
    expect(old.map(candidate => candidate.packId)).toEqual(['synthetic-card'])
    expect(port.findTriggerCandidates({ ...query, scope: { kind: 'department', departmentCode: 'GM' } })).toEqual([])
    expect(port.findTriggerCandidates({ ...query, context: { ...context, epoch: 'another-epoch' } })).toEqual([])
    expect(port.findTriggerCandidates({ ...query, context: { ...context, workspaceId: 'another-workspace' } })).toEqual([])
    expect(evaluate).toHaveBeenCalledTimes(1)
    for (let index = 0; index < 25; index += 1) registry.registerRawPack(syntheticPack(`synthetic-unmatched-${index}`, `UNMATCHED-${index}`))
    port.findTriggerCandidates(query)
    expect(evaluate).toHaveBeenCalledTimes(2)
    registry.registerRawPack(syntheticPack('synthetic-card', 'SYN-NEW', undefined, '2.0.0'))
    cardVersion = '2.0.0'
    expect(port.findTriggerCandidates(query)).toEqual([])
    expect(port.findTriggerCandidates({ ...query, conceptCodes: ['SYN-NEW'] })).toMatchObject([{ version: '2.0.0' }])
    enabled = false
    expect(port.findTriggerCandidates({ ...query, conceptCodes: ['SYN-NEW'] })).toEqual([])
    expect(old[0]?.version).toBe('1.0.0')
    expect(() => old[0]!.evaluation.matchedTriggerIds.push('tampered')).toThrow(TypeError)
    enabled = true
    expect(port.findTriggerCandidates({ ...query, conceptCodes: ['SYN-NEW'] })).toMatchObject([{ version: '2.0.0' }])
  })

  it('精确映射按审批和废止时点判定，同版本术语变动即时失效且保留旧结果', () => {
    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packs: [syntheticPack('synthetic-lab', 'SYN-LAB')] })
    let vocabulary: ConceptVocabulary = { version: '1', nodes: [], mappings: [{
      id: 'synthetic-mapping', sourceCode: 'LOCAL-LAB', sourceDisplay: '纯合成检验', sourceSystem: 'synthetic',
      targetConceptCode: 'SYN-LAB', version: '1', reviewStatus: 'approved', relation: 'exact', reviewerId: 'synthetic-reviewer',
      effectiveDate: '2026-12-11', approvedAt: '2026-12-11T03:30:00.000Z',
    }] }
    const port = createDiseasePackDeclarationReadPort({ registry, resolvePackVocabularyForContext: () => vocabulary })
    const query = { context: { workspaceId: 'synthetic', epoch: '1' }, scope: { kind: 'hospital' as const },
      ledger: ledger([fact({ itemCode: { code: 'LOCAL-LAB', display: '纯合成', system: 'synthetic' } })]) }
    const old = port.findTriggerCandidates(query)
    expect(old).toMatchObject([{ evaluation: { status: 'applicable' }, basis: [{ inputCode: 'LOCAL-LAB', matchedCode: 'SYN-LAB' }] }])
    expect(port.findTriggerCandidates({ ...query, ledger: ledger(query.ledger.facts, '2026-12-11T03:15:00.000Z') })).toEqual([])
    vocabulary = { ...vocabulary, mappings: vocabulary.mappings.map(mapping => ({ ...mapping, reviewStatus: 'deprecated', deprecatedAt: '2026-12-11T05:00:00.000Z' })) }
    expect(port.findTriggerCandidates(query)).toMatchObject([{ evaluation: { status: 'applicable' } }])
    expect(port.findTriggerCandidates({ ...query, ledger: ledger(query.ledger.facts, '2026-12-11T05:00:00.000Z') })).toEqual([])
    vocabulary = { ...vocabulary, mappings: [] }
    expect(port.findTriggerCandidates(query)).toEqual([])
    expect(old[0]?.evaluation.status).toBe('applicable')
    expect(diseasePackTriggerCandidateSchema.safeParse({ ...old[0], injected: true }).success).toBe(false)
  })

  it('复用跨就诊时序规则，同一天不同就诊仍可构成有顺序的依据', () => {
    const node: DiseasePackTriggerNode = { kind: 'fact', itemCodes: ['SYN-TIME'], presence: 'present', requireEligible: true }
    const sequence = diseasePackTriggerNodeSchema.parse(JSON.parse(`{
      "kind": "sequence", "first": ${JSON.stringify(node)}, "then": ${JSON.stringify(node)},
      "timestampField": "effectiveAt", "requireDistinctEncounters": true, "maxGapDays": 2
    }`))
    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packs: [syntheticPack('synthetic-time', 'SYN-TIME', sequence)] })
    const port = createDiseasePackDeclarationReadPort({ registry })
    const base = fact({ itemCode: { code: 'SYN-TIME', display: '合成', system: 'synthetic' },
      sourceContext: { encounterId: 'visit-one', codes: [], text: '', clinicalStatus: null, onsetAt: null } })
    const second = fact({ ...base, factId: 'synthetic-second', effectiveAt: '2026-12-11T03:30:00.000Z',
      sourceContext: { ...base.sourceContext!, encounterId: 'visit-two' } })
    const query = { context: { workspaceId: 'synthetic', epoch: '1' }, scope: { kind: 'hospital' as const } }
    expect(port.findTriggerCandidates({ ...query, ledger: ledger([base, second]) })).toMatchObject([{ evaluation: { status: 'applicable' } }])
    expect(port.findTriggerCandidates({ ...query, ledger: ledger([base, { ...second, sourceContext: base.sourceContext! }]) })).toMatchObject([{ evaluation: { status: 'not-triggered' } }])
    expect(port.findTriggerCandidates({ ...query, ledger: ledger([{ ...base, effectiveAt: '2026-12-08T03:00:00.000Z' }, second]) })).toMatchObject([{ evaluation: { status: 'not-triggered' } }])
  })

  it.each([
    ['未知', { presence: 'unknown' as const }],
    ['未问', { presence: 'not-asked' as const }],
    ['被取代', { relation: { supersedesFactId: null, supersededByFactId: 'new-version' } }],
    ['未采信外院', { institutionScope: 'external' as const }],
    ['不合格', { eligibleForScoringAndRedLine: false }],
    ['未来事实', { effectiveAt: '2026-12-12T00:00:00.000Z' }],
  ])('%s资料不会成为自动适用证据，原始代码或模型线索仅能召回建议', async (_name, overrides) => {
    const { context, port } = await boot()
    const evidence = ledger([fact(overrides)])
    const query = { context, scope: { kind: 'hospital' as const }, ledger: evidence }
    expect(port.findTriggerCandidates(query)).toEqual([])
    expect(port.findTriggerCandidates({ ...query, conceptCodes: ['R07.4'] })).toMatchObject([{
      evaluation: { status: 'not-triggered', basedOnFactVersions: [] },
    }])
    expect(port.findTriggerCandidates({ context, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛', asOf: AS_OF })).toMatchObject([{
      evaluation: { status: 'candidate-only', subject: null, basedOnFactVersions: [] },
    }])
  })

  it('编码命中后仍校验否定、正则、单位、时间窗及不适用规则', () => {
    const positive: DiseasePackTriggerNode = { kind: 'fact', category: 'laboratory', itemCodes: ['SYN-LAB'],
      presence: 'present', requireEligible: true, minValue: 5, unit: 'mmol/L', withinDays: 2, timestampField: 'effectiveAt', textPattern: '合成阳性' }
    const pack = syntheticPack('synthetic-precision', 'SYN-LAB', {
      kind: 'allOf', nodes: [positive, { kind: 'not', node: { kind: 'fact', itemCodes: ['SYN-EXCLUDE'], presence: 'present', requireEligible: true } }],
    })
    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packs: [{ ...pack,
      inapplicablePopulations: [{ id: 'synthetic-inapplicable', descriptionZh: '纯合成不适用', condition: { kind: 'fact', itemCodes: ['SYN-POP'], presence: 'present', requireEligible: true } }],
    }] })
    const port = createDiseasePackDeclarationReadPort({ registry })
    const base = fact({ category: 'laboratory', itemCode: { code: 'SYN-LAB', display: '合成', system: 'synthetic' }, value: { normalizedValue: { value: 6, unit: 'mmol/L' }, rawText: '合成阳性' } })
    const query = { context: { workspaceId: 'synthetic', epoch: '1' }, scope: { kind: 'hospital' as const } }
    expect(port.findTriggerCandidates({ ...query, ledger: ledger([base]) })).toMatchObject([{ evaluation: { status: 'applicable' } }])
    for (const change of [
      { presence: 'absent' as const }, { value: { normalizedValue: 6, rawText: '合成阳性' } },
      { value: { normalizedValue: { value: 6, unit: 'mg/dL' }, rawText: '合成阳性' } },
      { value: { normalizedValue: { value: 6, unit: 'mmol/L' }, rawText: '合成阴性' } },
      { effectiveAt: '2026-12-01T03:00:00.000Z' },
    ]) {
      expect(port.findTriggerCandidates({ ...query, ledger: ledger([fact({ ...base, ...change })]) })).toMatchObject([{ evaluation: { status: 'not-triggered' } }])
    }
    const extra = (code: string) => fact({ factId: code, itemCode: { code, display: '纯合成', system: 'synthetic' } })
    expect(port.findTriggerCandidates({ ...query, ledger: ledger([base, extra('SYN-EXCLUDE')]) })).toMatchObject([{ evaluation: { status: 'not-triggered' } }])
    expect(port.findTriggerCandidates({ ...query, ledger: ledger([base, extra('SYN-POP')]) })).toMatchObject([{
      evaluation: { status: 'inapplicable', matchedInapplicableIds: ['synthetic-inapplicable'], basedOnFactVersions: [{ factId: 'synthetic-chest-pain' }, { factId: 'SYN-POP' }] },
    }])
  })

  it('判断时点与总账快照必须一致，不能用旧资格判断新时点', () => {
    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packs: [syntheticPack('synthetic-as-of', 'R07.4')] })
    const port = createDiseasePackDeclarationReadPort({ registry })
    expect(() => port.findTriggerCandidates({ context: { workspaceId: 'synthetic', epoch: '1' }, scope: { kind: 'hospital' },
      ledger: ledger([fact()]), asOf: '2026-12-12T00:00:00.000Z' })).toThrow(/evaluatedAsOf/)
  })

  it('前缀和包同义词召回遵循 ASCII 边界，展示名和医院同义词不扩大主诉权限', () => {
    const base = syntheticPack('synthetic-prefix', 'SYN-DX', { kind: 'fact', itemCodePattern: '^SYN-DX', presence: 'present', requireEligible: true })
    const vocabulary: ConceptVocabulary = { version: '1', mappings: [], nodes: [
      { code: 'SYN-DX-01', displayZh: '仅展示名', synonyms: ['SYNTERM', '纯合成症状'], parentCode: null, layer: 'disease-pack', domain: 'diagnosis', packId: 'synthetic-prefix' },
    ] }
    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packs: [{ ...base, conceptVocabulary: vocabulary,
      triggers: [{ ...base.triggers[0], anchors: [{ codePrefixes: ['SYN-DX'] }] }],
    }] })
    const port = createDiseasePackDeclarationReadPort({ registry, resolvePackVocabularyForContext: () => ({ ...vocabulary,
      nodes: [...vocabulary.nodes, { code: 'SYN-DX-02', displayZh: '医院显示', synonyms: ['医院独有词'], parentCode: null, layer: 'hospital', domain: 'diagnosis' }],
    }) })
    const query = { context: { workspaceId: 'synthetic', epoch: '1' }, scope: { kind: 'hospital' as const }, asOf: AS_OF }
    expect(port.findTriggerCandidates({ ...query, conceptCodes: ['SYN-DX-999'] })).toMatchObject([{ basis: [{ matchedCode: 'SYN-DX', kind: 'concept-code' }] }])
    expect(port.findTriggerCandidates({ ...query, chiefComplaintText: 'synterm 纯合成症状' })).toMatchObject([{ evaluation: { status: 'candidate-only' } }])
    for (const chiefComplaintText of ['NOSYNTERM', 'SYNTERM123', '仅展示名', '医院独有词']) expect(port.findTriggerCandidates({ ...query, chiefComplaintText })).toEqual([])
  })

  it('查询中换版只影响下一次读取，当前调用继续持有旧包与旧词表快照', () => {
    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packs: [syntheticPack('synthetic-snapshot', 'R07.4')] })
    const port = createDiseasePackDeclarationReadPort({ registry })
    const originalEvaluate = packCore.evaluatePackActivation
    vi.spyOn(packCore, 'evaluatePackActivation').mockImplementationOnce((...args) => {
      registry.registerRawPack(syntheticPack('synthetic-snapshot', 'R07.4', undefined, '2.0.0'))
      return originalEvaluate(...args)
    })
    const query = { context: { workspaceId: 'synthetic', epoch: '1' }, scope: { kind: 'hospital' as const }, ledger: ledger([fact()]) }
    const first = port.findTriggerCandidates(query)
    expect(first).toMatchObject([{ version: '1.0.0', evaluation: { status: 'applicable' } }])
    expect(port.findTriggerCandidates(query)).toMatchObject([{ version: '2.0.0', evaluation: { status: 'applicable' } }])
    expect(first[0]?.version).toBe('1.0.0')
  })
})
