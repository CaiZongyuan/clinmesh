import { describe, expect, it } from 'vitest'
import { createEphemeralExamHarness } from '../src/dsap-exam-harness.ts'
import { createCdsExamScorerPort } from '../src/modules/cds/index.ts'
import { DiseasePackExamService, DiseasePackRegistry } from '../src/modules/clinical-evidence/index.ts'
import { runDiseasePackArtifactExam } from '../src/disease-pack-exam.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'

const asOf = '2026-12-10T08:00:00Z'

describe('无源码制品考卷公共入口', () => {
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

  it('必要事实类别尚不能物化时明确拒绝，不静默丢弃', async () => {
    await expect(runDiseasePackArtifactExam(artifactExamFixture({ bedsideFact: true, expectedUnavailable: true }), { asOf })).rejects.toMatchObject({ code: 'EXAM_HARNESS_UNAVAILABLE' })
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
