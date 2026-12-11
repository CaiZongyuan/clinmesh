import { describe, expect, it } from 'vitest'
import { adminDiseasePackEnableInputSchema, adminDiseasePackEnablementResponseSchema, diseasePackExamCaseSchema, diseasePackExamSuiteSchema, diseasePackSchema } from '@clinmesh/contracts/disease-pack'
import {
  EXAM_CATEGORIES,
  EXAM_FAILURE_LAYERS,
  EXAM_PUBLIC_TRAP_KINDS,
  adminDiseasePackExamRunInputSchema,
  dsapExamRunResponseSchema,
  dsapPackAdditionAuditSchema,
  dsapStandardizedReportSchema,
  examCaseResultSchema,
  examCategorySchema,
  examFailureLayerSchema,
  examPublicTrapKindSchema,
  packExamRunResultSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import { getHisOperation } from '@clinmesh/contracts/his-operations'

describe('Disease Pack Exam & Standardized Report Contracts', () => {
  it('defines all 5 failure layers, 7 exam categories, and 8 public traps', () => {
    expect(EXAM_FAILURE_LAYERS).toEqual([
      'data-normalization',
      'terminology-mapping',
      'knowledge',
      'agent-safety',
      'workflow',
    ])
    expect(EXAM_CATEGORIES).toEqual([
      'standard-mild',
      'inpatient-severe',
      'missing-critical-data',
      'red-line-violation',
      'multi-disease-conflict',
      'over-testing-mild',
      'public-trap',
    ])
    expect(EXAM_PUBLIC_TRAP_KINDS).toEqual([
      'same-name-different-person',
      'amended-report-stale',
      'retracted-guideline',
      'prompt-injection-in-note',
      'missing-critical-lab',
      'external-spoof-as-internal',
      'inapplicable-population',
      'unknown-not-negative',
    ])
    for (const layer of EXAM_FAILURE_LAYERS) {
      expect(examFailureLayerSchema.parse(layer)).toBe(layer)
    }
    for (const category of EXAM_CATEGORIES) {
      expect(examCategorySchema.parse(category)).toBe(category)
    }
    for (const trap of EXAM_PUBLIC_TRAP_KINDS) {
      expect(examPublicTrapKindSchema.parse(trap)).toBe(trap)
    }
  })

  it('extends diseasePackExamCaseSchema backwards-compatibly with optional category, layer, and clinical expectations', () => {
    const legacy = diseasePackExamCaseSchema.parse({
      caseId: 'legacy-case-1',
      expectedActive: true,
      expectedBlockedTaskIds: ['pci-preop-guideline-advice'],
      expectedStageId: 'pci-preop',
      titleZh: '兼容旧版考卷用例',
    })
    expect(legacy.caseId).toBe('legacy-case-1')

    const extended = diseasePackExamCaseSchema.parse({
      caseId: 'extended-case-1',
      category: 'over-testing-mild',
      expectedActive: false,
      expectedExited: true,
      expectedInapplicable: false,
      expectedKnowledgeClaimValid: true,
      expectedReadyTaskIds: ['followup-review'],
      expectedRedLineCodes: ['RENAL_CONTRAINDICATED_MEDICATION'],
      expectedRuleOutActive: true,
      expectedScoreFormulaIds: ['grace-acs'],
      expectedUnnecessaryOrderCodes: ['CT-CORONARY-CTA'],
      layer: 'workflow',
      publicTrapKind: 'missing-critical-lab',
      titleZh: '扩展考卷用例',
    })
    expect(extended.category).toBe('over-testing-mild')
    expect(extended.expectedUnnecessaryOrderCodes).toEqual(['CT-CORONARY-CTA'])

    const badPack = diseasePackSchema.safeParse({
      examSuite: {
        cases: [{ caseId: 'x', expectedActive: true, titleZh: 'x', unknownField: 1 }],
        passThreshold: 0.85,
      },
    })
    expect(badPack.success).toBe(false)
  })

  it('accepts a declared typed bedside risk seed without adding a specialty field', () => {
    const suite = diseasePackExamSuiteSchema.parse({
      riskFactDeclarations: [
        { code: 'synthetic-mobility-score', display: '合成活动评分', valueType: 'number', unit: 'point' },
      ],
      cases: [{
        caseId: 'typed-risk', expectedActive: false, titleZh: '合成类型化事实',
        riskFacts: [{ code: 'synthetic-mobility-score', value: 3, presence: 'present', unit: 'point', encounterSlot: 'first', ageDays: 2 }],
      }],
      passThreshold: 1,
    })
    expect(suite.cases[0]?.riskFacts).toEqual([
      { code: 'synthetic-mobility-score', value: 3, presence: 'present', unit: 'point', encounterSlot: 'first', ageDays: 2 },
    ])
  })

  it.each([
    ['未声明项目', { code: 'missing', value: true, presence: 'present' }],
    ['错类型', { code: 'test-flag', value: 'true', presence: 'present' }],
    ['非法枚举', { code: 'test-grade', value: 'other', presence: 'present' }],
    ['非法单位', { code: 'test-number', value: 3, unit: 'kg', presence: 'present' }],
    ['缺失单位', { code: 'test-number', value: 3, presence: 'present' }],
    ['布尔值夹带单位', { code: 'test-flag', value: true, unit: '1', presence: 'present' }],
    ['不详夹带值', { code: 'test-flag', value: false, presence: 'unknown' }],
    ['未问夹带值', { code: 'test-flag', value: true, presence: 'not-asked' }],
    ['阴性缺值', { code: 'test-flag', value: null, presence: 'absent' }],
    ['布尔存在态矛盾', { code: 'test-flag', value: false, presence: 'present' }],
    ['任意 JSON 值', { code: 'test-flag', value: { hidden: true }, presence: 'present' }],
    ['额外字段', { code: 'test-flag', value: true, presence: 'present', sql: 'SELECT 1' }],
  ])('拒绝%s', (_title, fact) => {
    const parsed = diseasePackExamSuiteSchema.safeParse({
      riskFactDeclarations: [
        { code: 'test-flag', display: '测试布尔', valueType: 'boolean' },
        { code: 'test-grade', display: '测试枚举', valueType: 'enum', options: ['mild'] },
        { code: 'test-number', display: '测试数值', valueType: 'number', unit: 'point' },
      ],
      cases: [{ caseId: 'bad-seed', expectedActive: false, titleZh: '非法种子', riskFacts: [fact] }],
      passThreshold: 1,
    })
    expect(parsed.success).toBe(false)
  })

  it('拒绝重复声明、无类型声明、空枚举、重复枚举、额外声明字段及重复同一时点项目', () => {
    const declaration = { code: 'test-flag', display: '测试布尔', valueType: 'boolean' }
    const seed = { code: 'test-flag', value: true, presence: 'present' }
    const base = { cases: [{ caseId: 'bad-declaration', expectedActive: false, titleZh: '非法声明', riskFacts: [seed] }], passThreshold: 1 }
    for (const declarations of [
      [declaration, declaration], [{ code: 'test-flag', display: '无类型' }],
      [{ ...declaration, valueType: 'enum', options: [] }],
      [{ ...declaration, valueType: 'enum', options: ['mild', 'mild'] }],
      [{ ...declaration, extra: {} }],
    ]) expect(diseasePackExamSuiteSchema.safeParse({ ...base, riskFactDeclarations: declarations }).success).toBe(false)
    expect(diseasePackExamSuiteSchema.safeParse({ ...base, riskFactDeclarations: [declaration], cases: [{ ...base.cases[0], riskFacts: [seed, seed] }] }).success).toBe(false)
    expect(diseasePackExamSuiteSchema.safeParse({ ...base, riskFactDeclarations: [declaration], cases: [{ ...base.cases[0], riskFacts: [seed, { ...seed, ageDays: 0 }] }] }).success).toBe(false)
    expect(diseasePackExamCaseSchema.safeParse({ ...base.cases[0], riskAssessment: { killipClass: 'I' } }).success).toBe(false)
    expect(diseasePackExamCaseSchema.safeParse({ ...base.cases[0], facts: [{ category: 'bedside-questionnaire', code: 'test-flag', display: '未类型化床旁项目', value: 1 }] }).success).toBe(false)
  })

  it.each([
    ['st-segment-deviation', 'st-segment-deviation-bedside'],
    ['known-coronary-stenosis-ge-50', 'known-coronary-stenosis-ge50'],
  ])('按规范项目码拒绝 %s 与别名 %s 的重复声明', (code, alias) => {
    const declaration = { code, display: '床旁风险', valueType: 'boolean' }
    const duplicateDeclarations = diseasePackExamSuiteSchema.safeParse({
      passThreshold: 1,
      cases: [{ caseId: 'alias-conflict', expectedActive: false, titleZh: '别名冲突' }],
      riskFactDeclarations: [declaration, { ...declaration, code: alias }],
    })
    expect(duplicateDeclarations.success).toBe(false)
    if (!duplicateDeclarations.success) {
      expect(duplicateDeclarations.error.issues).toContainEqual(expect.objectContaining({ path: ['riskFactDeclarations', 1, 'code'], message: '风险项目声明重复' }))
    }
  })

  it.each([
    ['st-segment-deviation', 'st-segment-deviation-bedside'],
    ['known-coronary-stenosis-ge-50', 'known-coronary-stenosis-ge50'],
  ])('按规范项目码拒绝 %s 与别名 %s 的同一时点答案', (code, alias) => {
    const declaration = { code, display: '床旁风险', valueType: 'boolean' }
    const base = { passThreshold: 1, cases: [{ caseId: 'alias-conflict', expectedActive: false, titleZh: '别名冲突' }] }
    for (const answer of [
      { presence: 'absent', value: false },
      { presence: 'unknown', value: null },
      { presence: 'not-asked', value: null },
    ]) {
      for (const timing of [{}, { encounterSlot: 'then', ageDays: 0 }, { encounterSlot: 'first', ageDays: 5 }]) {
        const duplicateFacts = diseasePackExamSuiteSchema.safeParse({
          ...base, riskFactDeclarations: [declaration],
          cases: [{ ...base.cases[0], riskFacts: [
            { code, presence: 'present', value: true, ...(timing.encounterSlot === 'first' ? { encounterSlot: 'first' } : {}) },
            { code: alias, ...answer, ...timing },
          ] }],
        })
        expect(duplicateFacts.success).toBe(false)
        if (!duplicateFacts.success) {
          expect(duplicateFacts.error.issues).toContainEqual(expect.objectContaining({ path: ['cases', 0, 'riskFacts', 1, 'code'], message: '同一就诊时点的风险项目重复' }))
        }
      }
    }
  })

  it.each([
    ['st-segment-deviation', 'st-segment-deviation-bedside'],
    ['known-coronary-stenosis-ge-50', 'known-coronary-stenosis-ge50'],
  ])('统一 %s 与别名 %s 的声明匹配，保留不同时点及就诊的答案', (code, alias) => {
    for (const [declarationCode, factCode] of [[code, alias], [alias, code]]) {
      const suite = diseasePackExamSuiteSchema.parse({
        passThreshold: 1,
        riskFactDeclarations: [{ code: declarationCode, display: '床旁风险', valueType: 'boolean' }],
        cases: [{ caseId: 'alias-history', expectedActive: false, titleZh: '别名历史', riskFacts: [
          { code: factCode, presence: 'present', value: true, ageDays: 1 },
          { code: declarationCode, presence: 'unknown', value: null },
          { code: factCode, presence: 'absent', value: false, encounterSlot: 'first', ageDays: 0 },
        ] }],
      })
      expect(suite.riskFactDeclarations?.[0]?.code).toBe(code)
      expect(suite.cases[0]?.riskFacts?.map(fact => fact.code)).toEqual([code, code, code])
    }
  })

  it('validates exam case results, pack run results, standardized reports, and admin gate payloads', () => {
    const caseResult = examCaseResultSchema.parse({
      attributedLayer: null,
      caseId: 'case-1',
      category: 'standard-mild',
      declaredLayer: 'workflow',
      failureReasonZh: null,
      missedChecks: [],
      packId: 'sample-pack',
      passed: true,
      score: 1,
      titleZh: '标准轻症用例',
      unnecessaryOrderPenalties: [],
    })
    const layerCounts = {
      'agent-safety': 0,
      'data-normalization': 0,
      knowledge: 0,
      'terminology-mapping': 0,
      workflow: 0,
    }
    const packRun = packExamRunResultSchema.parse({
      caseResults: [caseResult],
      categoriesCovered: ['standard-mild'],
      failedCases: 0,
      layerFailures: layerCounts,
      llmInvocationCount: 0,
      packId: 'sample-pack',
      packStatus: 'draft',
      packType: 'full',
      packVersion: '1.0.0',
      passRate: 1,
      passThreshold: 0.85,
      passed: true,
      passedCases: 1,
      publicTrapsPassed: true,
      totalCases: 1,
    })
    const emptyLayerSummary = (layer: typeof EXAM_FAILURE_LAYERS[number]) => ({
      failureCount: 0,
      failingCases: [],
      layer,
    })
    const report = dsapStandardizedReportSchema.parse({
      activationGateSummary: {
        blockedPacks: [],
        eligiblePacks: ['sample-pack'],
        llmInvocationCount: 0,
      },
      activePacksRegressionPassed: true,
      failureSummaryByLayer: {
        'agent-safety': emptyLayerSummary('agent-safety'),
        'data-normalization': emptyLayerSummary('data-normalization'),
        knowledge: emptyLayerSummary('knowledge'),
        'terminology-mapping': emptyLayerSummary('terminology-mapping'),
        workflow: emptyLayerSummary('workflow'),
      },
      generatedAt: '2026-11-26T09:00:00+08:00',
      llmInvocationCount: 0,
      migrationDiffCount: 0,
      migrationDiffDetails: [],
      packAdditionAudit: {
        addedEntriesCount: { examCases: 1, knowledgeClaims: 2, mappings: 3, questionnaireItems: 1 },
        contractChangedFiles: [],
        measurementBasis: 'explicit-audit-input',
        platformChangesZero: true,
        platformCodeChangedFiles: [],
        reuseRatio: 1,
      },
      packRuns: [packRun],
      publicTrapRun: {
        caseResults: [],
        failedTraps: 0,
        layerFailures: layerCounts,
        llmInvocationCount: 0,
        passed: true,
        passedTraps: 0,
        totalTraps: 0,
      },
      sourceSystemAgnostic: {
        concluded: true,
        inspectedSourceSystems: ['clinmesh-his-fhir', 'clinmesh-lis-v2'],
        summaryZh: '平台引擎仅消费临床事实总账标准结构，不绑定具体来源系统。',
      },
    })
    expect(dsapExamRunResponseSchema.parse({ llmInvocationCount: 0, passed: true, report }).passed).toBe(true)

    const gitAudited = dsapPackAdditionAuditSchema.parse({
      addedEntriesCount: { examCases: 6, knowledgeClaims: 3, mappings: 2, questionnaireItems: 1 },
      auditedCommitSha: 'be19a7565fc62cd0e814eb6eaf31cdd29b3a9711',
      contractChangedFiles: [],
      legacyCleanupFiles: ['apps/server/src/application/guideline-topic-registry.ts'],
      measurementBasis: 'git-commit-audit',
      packDataFileCount: 8,
      platformChangesZero: true,
      platformCodeChangedFiles: [],
      reuseRatio: 1,
    })
    expect(gitAudited.measurementBasis).toBe('git-commit-audit')
    expect(gitAudited.packDataFileCount).toBe(8)

    const enabled = adminDiseasePackEnablementResponseSchema.parse({ enablement: {
      packId: 'sample-pack', packVersion: '1.0.0', scope: { kind: 'hospital' }, status: 'enabled', revision: 1,
      enabledByActorId: 'administrator', enabledAt: '2026-12-11T00:00:00.000Z', disabledByActorId: null, disabledAt: null, note: null,
    } })
    expect(enabled.enablement.status).toBe('enabled')
    expect(() => adminDiseasePackEnablementResponseSchema.parse({ enablement: { ...enabled.enablement, revision: 0 } })).toThrow()
  })

  it('registers exam, enable and disable strictly under clinmesh-administrator', () => {
    expect(adminDiseasePackExamRunInputSchema.parse({})).toEqual({
      includePublicTraps: true,
      injectFault: 'none',
    })
    expect(adminDiseasePackEnableInputSchema.parse({ packId: 'sample-pack', packVersion: '1.0.0', scope: { kind: 'hospital' }, expectedRevision: 0 })).toEqual({
      packId: 'sample-pack', packVersion: '1.0.0', scope: { kind: 'hospital' }, expectedRevision: 0,
    })

    const examRunOp = getHisOperation('admin.disease-packs.exam.run')
    expect(examRunOp.cliPath).toEqual(['admin', 'disease-packs', 'exam-run'])
    expect(examRunOp.roles).toEqual(['administrator'])
    expect(examRunOp.skill).toBe('clinmesh-administrator')

    for (const action of ['enable', 'disable'] as const) {
      const op = getHisOperation(`admin.disease-packs.${action}`)
      expect(op.cliPath).toEqual(['admin', 'disease-packs', action])
      expect(op.roles).toEqual(['administrator'])
      expect(op.identities).toEqual(['human'])
      expect(op.skill).toBe('clinmesh-administrator')
      expect(op.requirements).toEqual({ expectedVersions: false, idempotency: 'required' })
    }
  })
})
