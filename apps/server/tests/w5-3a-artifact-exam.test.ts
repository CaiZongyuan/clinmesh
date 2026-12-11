import { describe, expect, it, vi } from 'vitest'
import { QuickJsOperatorSandbox } from '../src/modules/clinical-evidence/infra/operator-sandbox.ts'
import { createEphemeralExamHarness } from '../src/dsap-exam-harness.ts'
import { createCdsExamScorerPort } from '../src/modules/cds/index.ts'
import { DiseasePackExamService, DiseasePackRegistry, readDiseasePackDirectory } from '../src/modules/clinical-evidence/index.ts'
import { runDiseasePackArtifactExam } from '../src/disease-pack-exam.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const asOf = '2026-12-10T08:00:00Z'
const smokingOperatorSource = `function evaluate(json) {
  const fact = JSON.parse(json).facts.find(f => f.itemCode.code === 'smoking-status');
  return JSON.stringify(fact ? { kind: 'quantity', unit: '1', value: 1 } : { kind: 'unavailable', reason: 'insufficient-input' });
}`
const triageVitals = { diastolicMmHg: 80, systolicMmHg: 120, oxygenSaturationPct: 98, pulseBpm: 75 }
const riskFactDeclarations = [{ code: 'smoking-status', display: '合成吸烟史', valueType: 'enum' as const, options: ['never', 'current'] }]
const smokingFact = { code: 'smoking-status', presence: 'present', value: 'current' } as const

describe('无源码制品考卷公共入口', () => {
  it.each([
    { reason: 'cpu-budget-exceeded', deterministic: false, label: 'CPU 预算超限' },
    { reason: 'wall-clock-timeout', deterministic: false, label: '墙钟看门狗超时' },
    { reason: 'instruction-budget-exceeded', deterministic: true, label: '中断预算超限' },
    { reason: 'runtime-exception', deterministic: true, label: '执行异常' },
  ] as const)('失败报告保留单次 $reason 的原因与执行测量，不依赖算子已经降级', async failure => {
    const diagnostic = { ...failure, detail: 'SYNTHETIC_OPERATOR_DIAGNOSTIC', durationMs: 75.25, interruptTicks: 2, cacheHit: false }
    const spy = vi.spyOn(QuickJsOperatorSandbox.prototype, 'execute').mockResolvedValueOnce({
      ok: false, reason: diagnostic.reason, deterministic: diagnostic.deterministic,
      detail: diagnostic.detail, durationMs: diagnostic.durationMs, interruptTicks: diagnostic.interruptTicks, cacheHit: diagnostic.cacheHit,
    })
    try {
      const response = await runDiseasePackArtifactExam(artifactExamFixture(), { asOf })
      expect(response.passed).toBe(false)
      const failed = response.report.packRuns[0]?.caseResults[0]
      expect(failed?.failureReasonZh).toContain(failure.label)
      expect(failed?.failureReasonZh).toContain(diagnostic.reason)
      expect(failed?.failureReasonZh).toContain(diagnostic.detail)
      expect(failed?.observed?.operatorChecks).toEqual([expect.objectContaining({
        passed: false, actual: { kind: 'unavailable', reason: 'operator-failed' },
        failure: { reason: diagnostic.reason, deterministic: diagnostic.deterministic, detail: diagnostic.detail,
          durationMs: diagnostic.durationMs, interruptTicks: diagnostic.interruptTicks, cacheHit: diagnostic.cacheHit },
      })])
    } finally { spy.mockRestore() }
  })

  it('结果不符时失败消息列出期望与实际，不归类为执行异常', async () => {
    const response = await runDiseasePackArtifactExam(artifactExamFixture({
      source: 'function evaluate() { return JSON.stringify({kind:"quantity",unit:"mmol/L",value:99}) }',
    }), { asOf })
    expect(response.passed).toBe(false)
    const failed = response.report.packRuns[0]?.caseResults[0]
    expect(failed?.failureReasonZh).toContain('结果不符')
    expect(failed?.failureReasonZh).toContain('期望 {"kind":"quantity","unit":"mmol/L","value":5.2}')
    expect(failed?.failureReasonZh).toContain('实际 {"kind":"quantity","unit":"mmol/L","value":99}')
  })

  it.each([
    '2026-12-10T23:59:59Z',
    '2026-12-11T00:00:00Z',
    '2026-12-11T00:00:00+08:00',
    '2026-12-11T12:37:09Z',
    '2026-12-11T20:37:09+08:00',
  ])('官方日期版本在 %s 的真实考卷保持缺项语义，与 UTC 日期边界及偏移无关', async examAsOf => {
    const artifact = readDiseasePackDirectory(new URL('../disease-packs/coronary-cad', import.meta.url).pathname)
    expect(artifact.manifest.version).toBe('2026-12-11.r1')
    const response = await runDiseasePackArtifactExam(artifact, { asOf: examAsOf })
    expect(response.passed).toBe(true)
    expect(response.llmInvocationCount).toBe(0)
    expect(response.report.generatedAt).toBe(examAsOf)
    const preop = response.report.packRuns[0]?.caseResults.find(result => result.caseId === 'coronary-pci-preop-creatinine-gate')
    expect(preop).toMatchObject({ passed: true, observed: { operatorChecks: [{
      operatorId: 'ldl-comparison', operatorVersion: 1,
      expected: { kind: 'unavailable', reason: 'insufficient-input' },
      actual: { kind: 'unavailable', reason: 'insufficient-input' }, passed: true,
    }] } })
  })

  it('连续隔离考场复用精确制品的已校验字节码，每次执行仍新建客体全局状态', async () => {
    const artifact = artifactExamFixture({ operatorId: 'isolated-bytecode-cache', source: `
      var calls = 0;
      function evaluate() { calls += 1; return JSON.stringify({kind:'quantity',unit:'mmol/L',value:5.2*calls}); }
    ` })
    const execute = QuickJsOperatorSandbox.prototype.execute
    const cacheHits: boolean[] = []
    const spy = vi.spyOn(QuickJsOperatorSandbox.prototype, 'execute').mockImplementation(async function (this: QuickJsOperatorSandbox, request) {
      const result = await execute.call(this, request)
      cacheHits.push(result.cacheHit)
      return result
    })
    try {
      const first = await runDiseasePackArtifactExam(artifact, { asOf })
      const second = await runDiseasePackArtifactExam(artifact, { asOf })
      expect(first.passed).toBe(true)
      expect(second.passed).toBe(true)
      expect(cacheHits).toEqual([false, true])
      expect(first.llmInvocationCount + second.llmInvocationCount).toBe(0)
    } finally { spy.mockRestore() }
  })

  it.each([
    ['抛错代码', 'function evaluate() { throw new Error("PACKAGE_CODE_MUST_FAIL") }', false],
    ['包内正确代码', 'function evaluate() { return JSON.stringify({kind:"unavailable",reason:"insufficient-input"}) }', true],
  ])('同名平台公式不能替代%s执行', async (_name, source, passed) => {
    const response = await runDiseasePackArtifactExam(artifactExamFixture({
      operatorId: 'ckd-epi-2021', formulaRef: true, expectedUnavailable: true, source,
    }), { asOf })
    expect(response.passed).toBe(passed)
    expect(response.report.checks?.operators).toBe('executed')
    expect(response.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks).toEqual([
      expect.objectContaining({ actual: { kind: 'unavailable', reason: passed ? 'insufficient-input' : 'operator-failed' }, passed }),
    ])
  })

  it.each(['subjectKind', 'category'] as const)('其余四例通过也不能抵消通过 %s 声明的住院评分能力缺失', async (field) => {
    const artifact = artifactExamFixture({ cases: Array.from({ length: 5 }, (_, index) => ({
      caseId: `scoring-${index}`, titleZh: '合成评分能力检查', expectedActive: true,
      patient: { birthDate: '1964-06-15', gender: 'male' },
      ...(index < 4 ? { subjectKind: 'outpatient' as const } : field === 'subjectKind' ? { subjectKind: 'inpatient' as const } : { category: 'inpatient-severe' as const }),
      facts: [
        { category: 'laboratory', code: '13457-7', display: 'LDL-C', value: 2.6, unit: 'mmol/L' },
        { category: 'laboratory', code: '2160-0', display: '肌酐', value: 90, unit: 'umol/L' },
      ],
      expectedScoreFormulaIds: ['ckd-epi-2021'],
      operatorChecks: [{ operatorId: 'double-ldl', operatorVersion: 1, expected: { kind: 'quantity', unit: 'mmol/L', value: 5.2 } }],
    })) })
    await expect(runDiseasePackArtifactExam(artifact, { asOf })).rejects.toMatchObject({ code: 'EXAM_SCORER_UNAVAILABLE' })
  })

  it('门诊风险事实确实经总账及真实宿主交给沙箱', async () => {
    const response = await runDiseasePackArtifactExam(artifactExamFixture({
      operatorId: 'smoking-present', inputCategories: ['bedside-questionnaire'], source: smokingOperatorSource, riskFactDeclarations,
      cases: [{
        caseId: 'outpatient-risk', titleZh: '合成门诊吸烟事实', expectedActive: false, subjectKind: 'outpatient',
        riskFacts: [smokingFact],
        operatorChecks: [{ operatorId: 'smoking-present', operatorVersion: 1, expected: { kind: 'quantity', unit: '1', value: 1 } }],
      }],
    }), { asOf })
    expect(response.passed).toBe(true)
    expect(response.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks).toEqual([
      expect.objectContaining({ actual: { kind: 'quantity', unit: '1', value: 1 }, passed: true }),
    ])
  })

  it.each([
    ['subjectKind', 1], ['category', 1], ['subjectKind', 5], ['category', 5],
  ] as const)('通过 %s 声明的住院风险输入不能因预期输入不足或 %i 例通过率而静默丢弃', async (field, caseCount) => {
    const artifact = artifactExamFixture({
      operatorId: 'smoking-present', inputCategories: ['bedside-questionnaire'], source: smokingOperatorSource, riskFactDeclarations,
      cases: Array.from({ length: caseCount }, (_, index) => ({
        caseId: `risk-${index}`, titleZh: '合成风险物化能力检查', expectedActive: false,
        ...(index < caseCount - 1 ? { subjectKind: 'outpatient' as const }
          : { ...(field === 'subjectKind' ? { subjectKind: 'inpatient' as const } : { category: 'inpatient-severe' as const }), riskFacts: [smokingFact] }),
        operatorChecks: [{ operatorId: 'smoking-present', operatorVersion: 1, expected: { kind: 'unavailable', reason: 'insufficient-input' } }],
      })),
    })
    const response = await runDiseasePackArtifactExam(artifact, { asOf })
    expect(response.passed).toBe(false)
    expect(response.report.packRuns[0]).toMatchObject({ passed: false, passedCases: caseCount - 1, failedCases: 1 })
    expect(response.report.packRuns[0]?.caseResults.at(-1)?.observed?.operatorChecks).toEqual([
      expect.objectContaining({ expected: { kind: 'unavailable', reason: 'insufficient-input' }, actual: { kind: 'quantity', unit: '1', value: 1 }, passed: false }),
    ])
  })

  it.each(['outpatient', 'inpatient'] as const)('%s 显式重复答案刷新一天内触发，未重答的旧值仍过期', async (subjectKind) => {
    const response = await runDiseasePackArtifactExam(artifactExamFixture({
      operatorId: 'smoking-present', inputCategories: ['bedside-questionnaire'], source: smokingOperatorSource, riskFactDeclarations,
      triggerCondition: {
        kind: 'fact', category: 'bedside-questionnaire', itemCodes: ['smoking-status'],
        presence: 'present', requireEligible: true, timestampField: 'effectiveAt', withinDays: 1,
      },
      cases: [false, true].map(repeated => ({
        caseId: repeated ? 'current-repeated-answer' : 'expired-answer', titleZh: '合成重复作答时效检查', expectedActive: repeated, subjectKind,
        riskFacts: [
          { ...smokingFact, ageDays: 2 },
          ...(repeated ? [{ ...smokingFact, ageDays: 0 }] : []),
        ],
        operatorChecks: [{ operatorId: 'smoking-present', operatorVersion: 1, expected: { kind: 'quantity', unit: '1', value: 1 } }],
      })),
    }), { asOf })
    expect(response.passed, JSON.stringify(response.report.packRuns.flatMap(run => run.caseResults.filter(result => !result.passed)))).toBe(true)
    expect(response.llmInvocationCount).toBe(0)
    expect(response.report.packRuns[0]).toMatchObject({ passed: true, passedCases: 2, failedCases: 0 })
    expect(response.report.packRuns[0]?.caseResults).toEqual([
      expect.objectContaining({ caseId: 'expired-answer', passed: true, observed: expect.objectContaining({ activationStatus: 'inactive', activationReason: 'not-triggered' }) }),
      expect.objectContaining({ caseId: 'current-repeated-answer', passed: true, observed: expect.objectContaining({ activationStatus: 'active', activationReason: 'trigger-matched' }) }),
    ])
  })

  describe.each(['outpatient', 'inpatient'] as const)('%s 的前次风险制品考卷', (subjectKind) => {
    it.each([
      { presence: 'present', arrest: true, smoking: 'current', expectedValue: 11 },
      { presence: 'absent', arrest: false, smoking: 'never', expectedValue: 22 },
      { presence: 'unknown', arrest: null, smoking: null, expectedValue: 0 },
      { presence: 'not-asked', arrest: null, smoking: null, expectedValue: 0 },
    ] as const)('$presence 经真实总账和算子完成报告，保留前后就诊与相对时点', async ({ presence, arrest, smoking, expectedValue }) => {
      const operatorId = 'prior-risk-values'
      const source = `function evaluate(json) {
        const facts = JSON.parse(json).facts;
        const current = facts.find(f => f.itemCode.code === 'angina-episodes-24h');
        const arrest = facts.find(f => f.itemCode.code === 'cardiac-arrest-on-admission');
        const smoking = facts.find(f => f.itemCode.code === 'smoking-status');
        if (!current || current.value.normalizedValue !== 2 || current.effectiveAt !== '2026-12-10T08:00:00Z') throw new Error('CURRENT_RISK_MISSING');
        if (arrest && (arrest.effectiveAt !== '2026-12-08T08:00:00.000Z' || arrest.sourceContext.encounterId === current.sourceContext.encounterId)) throw new Error('PRIOR_ARREST_CONTEXT');
        if (smoking && (smoking.effectiveAt !== '2026-12-05T08:00:00.000Z' || smoking.sourceContext.encounterId === current.sourceContext.encounterId || arrest && smoking.sourceContext.encounterId !== arrest.sourceContext.encounterId)) throw new Error('PRIOR_SMOKING_CONTEXT');
        return JSON.stringify({ kind: 'quantity', unit: '1', value: (arrest ? (arrest.value.normalizedValue === true ? 10 : arrest.value.normalizedValue === false ? 20 : -100) : 0) + (smoking ? (smoking.value.normalizedValue === 'current' ? 1 : smoking.value.normalizedValue === 'never' ? 2 : -100) : 0) });
      }`
      const artifact = artifactExamFixture({
        operatorId, inputCategories: ['bedside-questionnaire'], source,
        riskFactDeclarations: [
          ...riskFactDeclarations,
          { code: 'cardiac-arrest-on-admission', display: '入院时心脏骤停', valueType: 'boolean' },
          { code: 'angina-episodes-24h', display: '24 小时心绞痛次数', valueType: 'number' },
        ],
        cases: [{
          caseId: `prior-risk-${subjectKind}-${presence}`, titleZh: '合成前后就诊风险', expectedActive: false, subjectKind,
          riskFacts: [
            { code: 'cardiac-arrest-on-admission', presence, value: arrest, encounterSlot: 'first', ageDays: 2 },
            { code: 'smoking-status', presence, value: smoking, encounterSlot: 'first' },
            { code: 'angina-episodes-24h', presence: 'present', value: 2, encounterSlot: 'then' },
          ],
          operatorChecks: [{ operatorId, operatorVersion: 1, expected: { kind: 'quantity', unit: '1', value: expectedValue } }],
        }],
      })
      const response = await runDiseasePackArtifactExam(artifact, { asOf })
      expect(response.passed).toBe(true)
      expect(response.llmInvocationCount).toBe(0)
      expect(response.report.packRuns[0]).toMatchObject({ passed: true, passedCases: 1, failedCases: 0 })
      expect(response.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks).toEqual([
        expect.objectContaining({ actual: { kind: 'quantity', unit: '1', value: expectedValue }, passed: true }),
      ])
    })
  })

  it.each(['subjectKind', 'category'] as const)('通过 %s 声明的住院分诊体征同样不能静默丢弃', async (field) => {
    const artifact = artifactExamFixture({ cases: [{
      caseId: 'inpatient-triage', titleZh: '合成住院体征物化能力检查', expectedActive: false, triageVitals,
      ...(field === 'subjectKind' ? { subjectKind: 'inpatient' as const } : { category: 'inpatient-severe' as const }),
      operatorChecks: [{ operatorId: 'double-ldl', operatorVersion: 1, expected: { kind: 'unavailable', reason: 'insufficient-input' } }],
    }] })
    await expect(runDiseasePackArtifactExam(artifact, { asOf })).rejects.toMatchObject({ code: 'EXAM_HARNESS_UNAVAILABLE' })
  })

  it.each(['outpatient', 'inpatient'] as const)('考场床旁物化端口直接支持 %s 风险事实', (subjectKind) => {
    const examScorer = createCdsExamScorerPort({ outpatientClinicalScoreSnapshot() { throw new Error('仅使用隔离评分器') } })
    const harness = createEphemeralExamHarness({ examScorer, nowIso: asOf, tokenSecret: 'synthetic-exam-secret' })
    try {
      const subject = harness.createSubject({ kind: subjectKind, nowIso: asOf })
      harness.seedBedsideRiskFacts({ subject, subjectKind, declarations: riskFactDeclarations, facts: [{ ...smokingFact, encounterSlot: 'then' }], nowIso: asOf, priorIso: '2026-12-05T08:00:00Z' })
      const ledger = harness.factLedger.buildInternalLedger(harness.context, { id: subject.subjectId, kind: subjectKind, patientId: subject.patientId }, { asOf })
      expect(ledger.facts.find(fact => fact.itemCode.code === 'smoking-status')).toMatchObject({ presence: 'present', value: { normalizedValue: 'current' }, eligibleForScoringAndRedLine: true })
    } finally { harness.close() }
  })

  it('考场门诊物化端口直接收到住院分诊体征时明确拒绝', () => {
    const examScorer = createCdsExamScorerPort({ outpatientClinicalScoreSnapshot() { throw new Error('仅使用隔离评分器') } })
    const harness = createEphemeralExamHarness({ examScorer, nowIso: asOf, tokenSecret: 'synthetic-exam-secret' })
    try {
      const subject = harness.createSubject({ kind: 'inpatient', nowIso: asOf })
      expect(() => harness.seedOutpatientCaseExtras({
        caseId: subject.subjectId, encounterId: subject.encounterId, nowIso: asOf, titleZh: '合成住院物化检查', triageVitals,
      })).toThrow(expect.objectContaining({ code: 'EXAM_HARNESS_UNAVAILABLE' }))
    } finally { harness.close() }
  })

  it('管理员查询仍可验证注册表保留的旧版本精确字节，且默认版本保持最新', async () => {
    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false })
    const older = artifactExamFixture()
    const newer = artifactExamFixture({ version: '1.2.4', expectedValue: 99 })
    registry.registerArtifact(older)
    registry.registerArtifact(newer)
    const examScorer = createCdsExamScorerPort({ outpatientClinicalScoreSnapshot() { throw new Error('仅使用隔离评分器') } })
    const harness = createEphemeralExamHarness({ examScorer, nowIso: asOf, tokenSecret: 'synthetic-exam-secret' })
    try {
      const service = new DiseasePackExamService({
        commands: harness.commands, diseasePacks: { registry }, examScorer,
        createExamHarness: createEphemeralExamHarness, tokenSecret: 'synthetic-exam-secret',
      })
      const response = await service.runExamSuite(harness.context, { packId: 'independent-exam', packVersion: '1.2.3', asOf })
      expect(response.passed).toBe(true)
      expect(response.report.artifacts).toEqual([{ packId: 'independent-exam', packVersion: '1.2.3', contentHash: older.contentHash }])
      const latest = await service.runExamSuite(harness.context, { packId: 'independent-exam', asOf })
      expect(latest.passed).toBe(false)
      expect(latest.report.artifacts).toEqual([{ packId: 'independent-exam', packVersion: '1.2.4', contentHash: newer.contentHash }])
      expect(registry.getEffective('independent-exam').contentHash).toBe(newer.contentHash)
    } finally { harness.close() }
  })

  it.each([
    ['错误数值', { expectedValue: 99 }],
    ['死循环', { source: 'function evaluate() { while (true) {} }' }],
    ['非法输出', { source: 'function evaluate() { return JSON.stringify({kind:"quantity", value:"bad", unit:"mmol/L"}) }' }],
    ['缺少必要事实', { missingFacts: true }],
  ])('%s 不能通过制品门禁', async (_name, options) => {
    const response = await runDiseasePackArtifactExam(artifactExamFixture(options), { asOf })
    expect(response.passed).toBe(false)
    expect(response.report.packRuns[0]?.failedCases).toBeGreaterThan(0)
    expect(response.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks).toEqual([expect.objectContaining({ passed: false })])
  })

  it('每场从干净母版克隆，并在缺少算子宿主时失败后关闭', async () => {
    const examScorer = createCdsExamScorerPort({ outpatientClinicalScoreSnapshot() { throw new Error('仅使用隔离评分器') } })
    const options = { examScorer, nowIso: asOf, tokenSecret: 'synthetic-exam-secret' }
    const first = createEphemeralExamHarness(options)
    const second = createEphemeralExamHarness(options)
    try {
      first.createSubject({ kind: 'outpatient', nowIso: asOf })
      expect(first.fhir.search(first.context, 'Patient', new URLSearchParams()).resources).toHaveLength(1)
      expect(second.fhir.search(second.context, 'Patient', new URLSearchParams()).resources).toHaveLength(0)
      const { executePackOperator, ...withoutOperator } = second
      expect(executePackOperator).toBeTypeOf('function')
      const service = new DiseasePackExamService({
        commands: second.commands, diseasePacks: { registry: new DiseasePackRegistry({ includeBuiltinDraftPacks: false }) },
        examScorer, createExamHarness: () => withoutOperator, tokenSecret: options.tokenSecret,
      })
      await expect(service.runArtifactExam(artifactExamFixture(), { asOf })).rejects.toMatchObject({ code: 'EXAM_HARNESS_UNAVAILABLE' })
      expect(() => second.fhir.search(second.context, 'Patient', new URLSearchParams())).toThrow()
      expect(first.fhir.search(first.context, 'Patient', new URLSearchParams()).resources).toHaveLength(1)
    } finally {
      first.close()
      second.close()
    }
    const fresh = createEphemeralExamHarness(options)
    try {
      expect(fresh.fhir.search(fresh.context, 'Patient', new URLSearchParams()).resources).toHaveLength(0)
    } finally { fresh.close() }
  })

  it('核对真实算子预期的输入不足结果', async () => {
    const response = await runDiseasePackArtifactExam(artifactExamFixture({ emptyNegative: true, expectedUnavailable: true }), { asOf })
    expect(response.passed).toBe(true)
    expect(response.report.packRuns[0]?.caseResults[0]?.observed?.operatorChecks).toEqual([expect.objectContaining({ actual: { kind: 'unavailable', reason: 'insufficient-input' }, passed: true })])
  })

  it('非类型化床旁类别在制品 schema 阶段明确拒绝，不静默丢弃', () => {
    expect(() => artifactExamFixture({ bedsideFact: true, expectedUnavailable: true })).toThrow(expect.objectContaining({ code: 'PACK_SCHEMA_INVALID' }))
  })

  it('所有声明算子都必须有考卷预期，不能以空覆盖通过', async () => {
    await expect(runDiseasePackArtifactExam(artifactExamFixture({ missingOperatorExam: true }), { asOf })).rejects.toMatchObject({ code: 'PACK_EXAM_FAILED' })
  })

  it('只信任快照字节，忽略调用方对解析对象的修改', async () => {
    const artifact = artifactExamFixture()
    artifact.pack.examSuite.cases[0]!.expectedActive = false
    const response = await runDiseasePackArtifactExam(artifact, { asOf })
    expect(response.passed).toBe(true)
  })

  it('拒绝被篡改的字节快照', async () => {
    const artifact = artifactExamFixture()
    const files = new Map(artifact.files)
    files.set('operators/double.js', Buffer.from('function evaluate() {}'))
    await expect(runDiseasePackArtifactExam({ ...artifact, files }, { asOf })).rejects.toMatchObject({ code: 'PACK_SIGNATURE_INVALID' })
  })

  it('连续与交错考场不共享算子降级状态或临床事实', async () => {
    const bad = artifactExamFixture({ source: 'function evaluate() { throw new Error("failed") }' })
    const good = artifactExamFixture()
    const responses = await Promise.all([runDiseasePackArtifactExam(bad, { asOf }), runDiseasePackArtifactExam(good, { asOf })])
    expect(responses.map(response => response.passed)).toEqual([false, true])
    const repeated = await runDiseasePackArtifactExam(good, { asOf })
    expect(repeated.report.packRuns[0]?.caseResults[0]?.observed?.eligibleFactCount).toBe(2)
    expect(repeated.passed).toBe(true)
  })

  it('验证候选精确字节、真实沙箱结果及全部公共陷阱，不要求仓库病例编号', async () => {
    const artifact = artifactExamFixture()
    const report = await runDiseasePackArtifactExam(artifact, { asOf })
    expect(report).toMatchObject({ passed: true, llmInvocationCount: 0, report: {
      gateVersion: 'artifact-exam-v1', generatedAt: asOf,
      artifacts: [{ packId: 'independent-exam', packVersion: '1.2.3', contentHash: artifact.contentHash }],
      checks: { packCases: 'executed', operators: 'executed', publicTraps: 'executed', sourceAudit: 'not-run', officialOperatorLocks: 'not-run', frozenBaseline: 'not-run' },
      migrationDiffCount: null, activePacksRegressionPassed: null,
      publicTrapRun: { passed: true, totalTraps: 8, passedTraps: 8 },
    } })
    expect(report.report.packRuns[0]?.caseResults[0]).toMatchObject({ passed: true, observed: { operatorChecks: [{ actual: { kind: 'quantity', unit: 'mmol/L', value: 5.2 }, passed: true }] } })
  })
})
