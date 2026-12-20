import { describe, expect, it } from 'vitest'
import {
  DISEASE_PACK_DATA_SECTION_FILENAMES,
  DISEASE_PACK_DATA_SECTION_SCHEMAS,
  DISEASE_PACK_EXCLUSIVE_SLOTS,
  DISEASE_PACK_RELATION_KINDS,
  diseasePackDeclarationSchema,
  diseasePackFollowUpProtocolsSectionSchema,
  diseasePackManifestSchema,
  diseasePackPreVisitQuestionsSectionSchema,
  diseasePackSafetyDeclarationsSectionSchema,
  diseasePackSchema,
  diseasePackSummaryBlocksSectionSchema,
  matchesAsciiWordBoundaryTerm,
} from '../src/disease-pack.ts'

const SHA_A = 'a'.repeat(64)

it('资料依赖可显式选用 optional，历史清单不补字段且仍拒绝任意依赖扩展', () => {
  const legacy = buildBaseManifest({ terminologyDependencies: [{ id: 'synthetic-release', versionRange: '1.0.0' }] })
  expect(diseasePackManifestSchema.parse(legacy)).toEqual(legacy)
  const optional = buildBaseManifest({ referenceDataDependencies: [{ id: 'synthetic-release', versionRange: '*', optional: true }] })
  expect(diseasePackManifestSchema.parse(optional)).toEqual(optional)
  expect(diseasePackManifestSchema.safeParse(buildBaseManifest({ referenceDataDependencies: [{ id: 'synthetic-release', versionRange: '*', optional: 'true' }] })).success).toBe(false)
  expect(diseasePackManifestSchema.safeParse(buildBaseManifest({ referenceDataDependencies: [{ id: 'synthetic-release', versionRange: '*', publicKey: 'forbidden' }] })).success).toBe(false)
})
const SHA_B = 'b'.repeat(64)

function buildBaseManifest(overrides: Record<string, unknown> = {}) {
  return {
    applicability: {
      autoActivateOn: {
        completedProcedureCodePrefixes: ['36.07'],
        confirmedDiagnosisCodePrefixes: ['I25'],
        hospitalEnrollmentTags: ['cad-cohort'],
      },
      departmentCodes: ['CARD', 'GM'],
      specialtyClinicCodes: ['CLINIC-CAD'],
    },
    dependencies: [],
    exclusiveSlots: ['stages-and-pathway', 'order-sets', 'primary-follow-up-protocol'],
    formatVersion: 2 as const,
    id: 'synthetic-cardio-pack',
    operators: [],
    packType: 'full' as const,
    platformVersionRange: '>=0.1.0',
    publisher: 'clinmesh-official',
    referenceDataDependencies: [],
    relations: [],
    signingKeyId: null,
    specialty: 'cardiology',
    status: 'active' as const,
    supportedTasks: ['followup-review'],
    terminologyDependencies: [],
    titleEn: 'Synthetic Coronary Disease Pack',
    titleZh: '冠心病合成专病包',
    version: '2026-12-09.r1',
    ...overrides,
  }
}

const VALID_CLAIM_ANCHOR = {
  locator: 'PDF 物理第 4 页',
  page: 4,
  quoteFragment: '对比剂剂量与 eGFR 的比值不能大于 3.7',
  sha256: SHA_A,
  sourceId: 'synthetic-guide-2026',
  title: '合成心血管指南（2026）',
  version: '2026',
}

function buildValidPreVisitQuestions() {
  return [
    {
      conceptCode: 'R07',
      id: 'q-chest-discomfort',
      promptZh: '近两周内是否出现过胸闷、胸痛或活动后胸骨后压迫感？',
      quickOptions: [
        { id: 'opt-yes', labelZh: '有上述不适', mappedPresence: 'present' as const },
        { id: 'opt-no', labelZh: '无上述不适', mappedPresence: 'absent' as const },
        { id: 'opt-cant-recall', labelZh: '记不清', mappedPresence: 'unknown' as const, unknownKind: 'cannot-recall' as const },
        { id: 'opt-not-tested', labelZh: '没查过', mappedPresence: 'unknown' as const, unknownKind: 'not-tested' as const },
      ],
      triggerAnchors: [{ category: 'diagnosis' as const, codePrefixes: ['R07'] }],
      visitKinds: ['first-visit' as const, 'follow-up' as const],
    },
  ]
}

function buildValidFollowUpProtocols() {
  return [
    {
      abnormalityRules: [
        {
          conceptCode: 'R07',
          id: 'rule-recurrent-chest-pain',
          inputSource: { collectionItemIds: ['t7-chest-pain', 't30-chest-pain'], kind: 'collection-items' as const },
          operator: 'present' as const,
          rationaleZh: '随访期间再发胸痛须立即红旗预警并转急诊评估',
          severity: 'urgent-red-flag' as const,
        },
        {
          conceptCode: 'antiplatelet-discontinuation-intent',
          id: 'rule-discontinuation-inquiry',
          inputSource: { collectionItemIds: ['t14-dapt-discontinuation'], kind: 'collection-items' as const },
          operator: 'discontinuation-inquiry' as const,
          rationaleZh: '患者询问能否停药但尚未停药时入当日人工档评估',
          severity: 'same-day-manual' as const,
        },
        {
          conceptCode: 'antiplatelet-adherence',
          id: 'rule-antiplatelet-non-adherent',
          inputSource: { collectionItemIds: ['t7-dapt-adh', 't14-dapt-adh'], kind: 'collection-items' as const },
          operator: 'non-adherent' as const,
          rationaleZh: '抗血小板漏服或自行停药须当日人工随访干预',
          severity: 'same-day-manual' as const,
        },
        {
          conceptCode: 'ckd-epi-2021-egfr',
          id: 'rule-derived-egfr-low',
          inputSource: { derivedInputId: 'derived-egfr', kind: 'derived-input' as const },
          operator: 'lt' as const,
          rationaleZh: '由血肌酐派生的 eGFR 低于 30 触发红旗复核',
          severity: 'urgent-red-flag' as const,
          thresholdValue: 30,
          unit: 'mL/min/1.73m2',
        },
        {
          conceptCode: '8480-6',
          id: 'rule-sbp-mild-elevated',
          inputSource: { collectionItemIds: ['t14-sbp'], kind: 'collection-items' as const },
          operator: 'gte' as const,
          rationaleZh: '收缩压轻度偏高纳入常规随访复核',
          severity: 'routine' as const,
          thresholdValue: 140,
          unit: 'mmHg',
        },
      ],
      applicableStageIds: ['follow-up'],
      candidateTimepoints: [
        {
          collectionItems: [
            { conceptCode: 'R07', id: 't7-chest-pain', kind: 'symptom-question' as const, labelZh: '有无再发胸痛或胸闷', required: true },
            { conceptCode: 'antiplatelet-adherence', id: 't7-dapt-adh', kind: 'medication-adherence' as const, labelZh: '双抗按时服药依从性', required: true },
          ],
          id: 't-plus-7',
          labelZh: '计划生效后第 7 天（T+7）',
          offsetDays: 7,
          windowAfterDays: 2,
          windowBeforeDays: 1,
        },
        {
          collectionItems: [
            { conceptCode: '8480-6', id: 't14-sbp', kind: 'measurement' as const, labelZh: '居家收缩压', required: true, unit: 'mmHg' },
            { conceptCode: 'antiplatelet-adherence', id: 't14-dapt-adh', kind: 'medication-adherence' as const, labelZh: '双抗按时服药依从性', required: true },
            { conceptCode: 'antiplatelet-discontinuation-intent', id: 't14-dapt-discontinuation', kind: 'medication-adherence' as const, labelZh: '是否询问能否停药', required: true },
          ],
          id: 't-plus-14',
          labelZh: '计划生效后第 14 天（T+14）',
          offsetDays: 14,
          windowAfterDays: 3,
          windowBeforeDays: 2,
        },
        {
          collectionItems: [
            { conceptCode: '13457-7', id: 't30-ldl', kind: 'measurement' as const, labelZh: '复查 LDL-C', required: true, unit: 'mmol/L' },
            { conceptCode: '2160-0', id: 't30-scr', kind: 'measurement' as const, labelZh: '复查血清肌酐', required: true, unit: 'umol/L' },
            { conceptCode: 'R07', id: 't30-chest-pain', kind: 'symptom-question' as const, labelZh: '有无活动后胸闷胸痛', required: true },
          ],
          id: 't-plus-30',
          labelZh: '计划生效后第 30 天（T+30）',
          offsetDays: 30,
          windowAfterDays: 7,
          windowBeforeDays: 3,
        },
      ],
      derivedInputs: [
        {
          id: 'derived-egfr',
          labelZh: '由复查血肌酐派生 eGFR',
          operatorId: 'ckd-epi-2021',
          operatorVersion: 1,
          outputConceptCode: 'ckd-epi-2021-egfr',
          sourceCollectionConceptCodes: ['2160-0'],
          unit: 'mL/min/1.73m2',
        },
      ],
      educationNodes: [
        {
          id: 'edu-dapt-adherence',
          summaryZh: '说明按时服用抗血小板药及识别出血征兆的注意事项',
          timepointIds: ['t-plus-7', 't-plus-14'],
          titleZh: '双联抗血小板用药与出血识别宣教',
          topicCode: 'cad-dapt-education',
        },
      ],
      escalationThresholds: [
        {
          consecutiveCount: 1,
          descriptionZh: '任一次出现红旗症状立即触发急诊转介升级',
          id: 'esc-urgent-red-flag',
          targetAction: 'immediate-emergency-referral' as const,
          triggerSeverity: 'urgent-red-flag' as const,
        },
        {
          consecutiveCount: 2,
          descriptionZh: '连续 2 次当日人工级异常升级为面对面门诊复诊',
          id: 'esc-same-day-repeat',
          targetAction: 'in-person-visit-upgrade' as const,
          triggerSeverity: 'same-day-manual' as const,
          withinDays: 14,
        },
      ],
      exitConditions: [
        {
          descriptionZh: '完成全部既定随访时点且连续评估稳定后转入常规慢病随访',
          id: 'exit-completed',
          kind: 'completed-schedule' as const,
        },
      ],
      id: 'cad-post-discharge-followup',
      mandatoryInPersonTimepointIds: ['t-plus-30'],
      referralConditions: [
        {
          descriptionZh: '再发静息性胸痛或活动性消化道出血时转急诊或心内科紧急评估',
          id: 'ref-emergency-cardiology',
          targetDepartmentCode: 'CARD',
          targetSpecialty: 'cardiology',
          urgency: 'emergency' as const,
        },
      ],
      titleZh: '冠心病出院后 30 天核心随访方案',
      version: '1.0.0',
    },
  ]
}

function buildValidSummaryBlocks() {
  return [
    {
      id: 'cad-key-metrics',
      kind: 'key-metrics-and-scores' as const,
      metrics: [
        { conceptCode: '13457-7', labelZh: 'LDL-C', missingLabelZh: '缺近期 LDL-C 记录', unit: 'mmol/L' },
      ],
      missingDisplayPolicy: {
        defaultMissingTextZh: '缺失（未查或无有效记录）',
        showMissingInputs: true as const,
      },
      operatorRefs: [
        { labelZh: 'ASCVD 血脂目标分层', missingLabelZh: '缺血脂分层必需输入', operatorId: 'ascvd-ldl-target', version: 1 },
      ],
      titleZh: '心血管关键指标与评分态势',
    },
    {
      conceptCode: '13457-7',
      id: 'cad-ldl-trend',
      kind: 'multi-timepoint-trend' as const,
      labelZh: 'LDL-C 纵向变化趋势',
      minPoints: 2,
      missingLabelZh: '不足两次 LDL-C 记录，暂无法呈现趋势',
      titleZh: '血脂多时点趋势',
      trendOperatorRef: { operatorId: 'multi-timepoint-trend-slope', version: 1 },
      unit: 'mmol/L',
      windowDays: 180,
    },
    {
      comparisonAttributes: [
        { attributeCode: 'max-diameter-mm', labelZh: '最大径线', unit: 'mm' },
        { attributeCode: 'stenosis-pct', labelZh: '管腔狭窄比例', unit: '%' },
      ],
      id: 'coronary-lesion-comparison',
      kind: 'cross-period-lesion-comparison' as const,
      lesionCategory: 'coronary-plaque-lesion',
      missingLabelZh: '缺少两期结构化病灶记录，无法跨期对照',
      titleZh: '跨期冠脉结构化病灶对照',
    },
  ]
}

function buildValidSafetyDeclarations() {
  return [
    {
      anchor: VALID_CLAIM_ANCHOR,
      applicabilityCondition: {
        category: 'diagnosis' as const,
        itemCodePattern: '^I25',
        kind: 'fact' as const,
        presence: 'present' as const,
        requireEligible: true,
      },
      citationClaimId: 'claim-contrast-limit',
      conceptCode: 'contrast-to-egfr-ratio',
      id: 'target-contrast-egfr-ratio',
      kind: 'numeric-target' as const,
      labelZh: '含碘对比剂剂量与 eGFR 比值上限',
      operator: 'lte' as const,
      rationaleZh: '介入术前及术中控制对比剂剂量与 eGFR 比值不大于 3.7',
      targetValue: 3.7,
      tightenDirection: 'lower-is-stricter' as const,
      unit: 'ratio',
    },
  ]
}

function buildFullPack(overrides: Record<string, unknown> = {}) {
  return {
    conceptVocabulary: {
      mappings: [],
      nodes: [
        {
          code: 'syn-cad-target',
          displayEn: 'Coronary Artery Disease',
          displayZh: '冠状动脉粥样硬化性心脏病',
          domain: 'diagnosis' as const,
          layer: 'disease-pack' as const,
          packId: 'synthetic-cardio-pack',
          parentCode: null,
          synonyms: ['冠心病', '急性冠脉综合征', '心梗'],
        },
        {
          code: 'R07',
          displayEn: 'Chest Pain',
          displayZh: '胸痛',
          domain: 'symptom-or-questionnaire' as const,
          layer: 'disease-pack' as const,
          packId: 'synthetic-cardio-pack',
          parentCode: null,
          synonyms: ['胸痛', '胸闷'],
        },
      ],
      version: '1.0.0',
    },
    examSuite: {
      cases: [
        {
          caseId: 'case-1',
          expectedActive: true,
          titleZh: '正例',
        },
      ],
      passThreshold: 1,
    },
    followUpProtocols: buildValidFollowUpProtocols(),
    knowledgeSnapshots: [
      {
        claims: [
          {
            anchor: VALID_CLAIM_ANCHOR,
            applicabilityCondition: {
              category: 'diagnosis' as const,
              itemCodePattern: '^I25',
              kind: 'fact' as const,
              presence: 'present' as const,
              requireEligible: true,
            },
            associatedConceptCodes: ['2160-0'],
            effectiveFrom: '2026-06-01T00:00:00Z',
            id: 'claim-contrast-limit',
            packId: 'synthetic-cardio-pack',
            reviewerId: null,
            statementZh: '对比剂剂量与 eGFR 比值不能大于 3.7。',
            status: 'auto-verified' as const,
            topicId: 'contrast-topic',
            version: '1.0.0',
          },
        ],
        effectiveFrom: '2026-06-01T00:00:00Z',
        snapshotVersion: '2026.06.v1',
        topics: [
          {
            effectiveFrom: '2026-06-01T00:00:00Z',
            id: 'contrast-topic',
            limitationsZh: ['仅用于合成测试'],
            navigationZh: '合成测试导航',
            packId: 'synthetic-cardio-pack',
            references: [VALID_CLAIM_ANCHOR],
            reviewerId: null,
            status: 'auto-verified' as const,
            titleZh: '对比剂肾保护',
            version: '1.0.0',
          },
        ],
      },
    ],
    manifest: buildBaseManifest(),
    preVisitQuestions: buildValidPreVisitQuestions(),
    readinessTasks: [
      {
        criticalItems: [{ itemCode: '2160-0', labelZh: '血清肌酐' }],
        secondaryItems: [],
        taskId: 'followup-review',
        titleZh: '随访复查',
      },
    ],
    safetyDeclarations: buildValidSafetyDeclarations(),
    stages: [
      {
        entryCondition: {
          category: 'diagnosis' as const,
          itemCodePattern: '^I25',
          kind: 'fact' as const,
          presence: 'present' as const,
          requireEligible: true,
        },
        id: 'follow-up',
        order: 1,
        titleZh: '随访期',
      },
    ],
    summaryBlocks: buildValidSummaryBlocks(),
    toolPolicy: {
      allowedTools: ['outpatient.case.read'],
      forbiddenActions: ['auto-prescribe-medication', 'sign-clinical-document', 'autonomous-treatment-decision'],
    },
    triggers: [
      {
        anchors: [{ category: 'diagnosis' as const, codePrefixes: ['R07', 'I25'] }],
        condition: {
          category: 'diagnosis' as const,
          itemCodePattern: '^(?:R07|I25)',
          kind: 'fact' as const,
          presence: 'present' as const,
          requireEligible: true,
        },
        id: 'cardio-trigger',
      },
    ],
    ...overrides,
  }
}

describe('Disease Pack W5-1b declaration contracts', () => {
  it('registers all four new data section filenames and strict schemas and exports ASCII word-boundary matcher', () => {
    expect(DISEASE_PACK_DATA_SECTION_FILENAMES).toEqual(
      expect.arrayContaining([
        'data/pre-visit-questions.json',
        'data/follow-up-protocols.json',
        'data/summary-blocks.json',
        'data/safety-declarations.json',
      ]),
    )
    expect(DISEASE_PACK_DATA_SECTION_SCHEMAS['data/pre-visit-questions.json']).toBe(diseasePackPreVisitQuestionsSectionSchema)
    expect(DISEASE_PACK_DATA_SECTION_SCHEMAS['data/follow-up-protocols.json']).toBe(diseasePackFollowUpProtocolsSectionSchema)
    expect(DISEASE_PACK_DATA_SECTION_SCHEMAS['data/summary-blocks.json']).toBe(diseasePackSummaryBlocksSectionSchema)
    expect(DISEASE_PACK_DATA_SECTION_SCHEMAS['data/safety-declarations.json']).toBe(diseasePackSafetyDeclarationsSectionSchema)
    expect(DISEASE_PACK_EXCLUSIVE_SLOTS).toEqual(['stages-and-pathway', 'order-sets', 'primary-follow-up-protocol'])
    expect(DISEASE_PACK_RELATION_KINDS).toEqual(['more-specific-than', 'composed-of'])
    expect(matchesAsciiWordBoundaryTerm('check FH panel', 'FH')).toBe(true)
    expect(matchesAsciiWordBoundaryTerm('check AFH1 panel', 'FH')).toBe(false)
  })

  it('validates manifest applicability, relations, exclusiveSlots and preserves omission on legacy v2 manifests', () => {
    const valid = diseasePackManifestSchema.parse(buildBaseManifest({
      relations: [
        { kind: 'more-specific-than', targetPackId: 'general-cardiology' },
        { kind: 'composed-of', targetPackId: 'hypertension-core' },
      ],
    }))
    expect(valid.applicability?.departmentCodes).toEqual(['CARD', 'GM'])
    expect(valid.exclusiveSlots).toEqual(['stages-and-pathway', 'order-sets', 'primary-follow-up-protocol'])
    expect(valid.relations).toHaveLength(2)

    // Legacy v2 manifest omitting new optional fields must NOT receive injected defaults
    const legacyRaw = buildBaseManifest()
    delete (legacyRaw as { applicability?: unknown }).applicability
    delete (legacyRaw as { exclusiveSlots?: unknown }).exclusiveSlots
    delete (legacyRaw as { relations?: unknown }).relations
    const legacyParsed = diseasePackManifestSchema.parse(legacyRaw)
    expect(legacyParsed.applicability).toBeUndefined()
    expect(legacyParsed.exclusiveSlots).toBeUndefined()
    expect(legacyParsed.relations).toBeUndefined()

    // Declaration projection normalizes omitted fields cleanly
    const normalizedDecl = diseasePackDeclarationSchema.parse({
      contentHash: SHA_A,
      followUpProtocols: [],
      manifest: legacyParsed,
      preVisitQuestions: [],
      safetyDeclarations: [],
      summaryBlocks: [],
    })
    expect(normalizedDecl.manifest.applicability.departmentCodes).toEqual([])
    expect(normalizedDecl.manifest.exclusiveSlots).toEqual([])
    expect(normalizedDecl.manifest.relations).toEqual([])

    expect(diseasePackManifestSchema.safeParse(buildBaseManifest({
      relations: [{ kind: 'more-specific-than', targetPackId: 'synthetic-cardio-pack' }],
    })).success).toBe(false)

    expect(diseasePackManifestSchema.safeParse(buildBaseManifest({
      exclusiveSlots: ['order-sets', 'order-sets'],
    })).success).toBe(false)

    expect(diseasePackManifestSchema.safeParse(buildBaseManifest({
      applicability: {
        autoActivateOn: { confirmedDiagnosisCodePrefixes: ['I25'] },
        extraField: true,
      },
    })).success).toBe(false)
  })

  it('parses a complete pack with all four new sections and constructs a strict DiseasePackDeclaration snapshot', () => {
    const parsed = diseasePackSchema.parse(buildFullPack())
    expect(parsed.preVisitQuestions).toHaveLength(1)
    expect(parsed.followUpProtocols).toHaveLength(1)
    expect(parsed.summaryBlocks).toHaveLength(3)
    expect(parsed.safetyDeclarations).toHaveLength(1)

    const declaration = diseasePackDeclarationSchema.parse({
      contentHash: SHA_A,
      followUpProtocols: parsed.followUpProtocols ?? [],
      manifest: parsed.manifest,
      preVisitQuestions: parsed.preVisitQuestions ?? [],
      safetyDeclarations: parsed.safetyDeclarations ?? [],
      summaryBlocks: parsed.summaryBlocks ?? [],
    })
    expect(declaration.contentHash).toBe(SHA_A)
    expect(declaration.manifest.id).toBe('synthetic-cardio-pack')
  })

  it('rejects extra fields in all four new data sections', () => {
    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      extraField: 1,
      preVisitQuestions: buildValidPreVisitQuestions(),
    }).success).toBe(false)

    expect(diseasePackFollowUpProtocolsSectionSchema.safeParse({
      followUpProtocols: [{ ...buildValidFollowUpProtocols()[0], unexpected: true }],
    }).success).toBe(false)

    expect(diseasePackSummaryBlocksSectionSchema.safeParse({
      summaryBlocks: [{ ...buildValidSummaryBlocks()[0], recommendedActionZh: '建议立即处方阿司匹林' }],
    }).success).toBe(false)

    expect(diseasePackSafetyDeclarationsSectionSchema.safeParse({
      safetyDeclarations: [{ ...buildValidSafetyDeclarations()[0], extraField: 'nope' }],
    }).success).toBe(false)
  })

  it('enforces two distinct, semantically accurate "记不清" and "没查过" unknown options and rejects invalid unknownKind usage', () => {
    const baseQuestion = buildValidPreVisitQuestions()[0]!

    // Missing "记不清"
    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: baseQuestion.quickOptions.filter(opt => opt.unknownKind !== 'cannot-recall'),
      }],
    }).success).toBe(false)

    // Missing "没查过"
    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: baseQuestion.quickOptions.filter(opt => opt.unknownKind !== 'not-tested'),
      }],
    }).success).toBe(false)

    // Single merged option "记不清或没查过" cannot satisfy both
    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: [
          { id: 'opt-yes', labelZh: '确定有', mappedPresence: 'present' },
          { id: 'opt-no', labelZh: '确定没有', mappedPresence: 'absent' },
          { id: 'opt-merged', labelZh: '记不清或没查过', mappedPresence: 'unknown', unknownKind: 'cannot-recall' },
        ],
      }],
    }).success).toBe(false)

    // Duplicate cannot-recall option rejected
    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: [
          ...baseQuestion.quickOptions,
          { id: 'opt-cant-recall-2', labelZh: '实在记不清', mappedPresence: 'unknown', unknownKind: 'cannot-recall' },
        ],
      }],
    }).success).toBe(false)

    // Misleading labels ("确定有" / "确定没有") carrying unknownKind on unknown presence rejected
    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: [
          { id: 'opt-bad-1', labelZh: '确定有', mappedPresence: 'unknown', unknownKind: 'cannot-recall' },
          { id: 'opt-bad-2', labelZh: '确定没有', mappedPresence: 'unknown', unknownKind: 'not-tested' },
        ],
      }],
    }).success).toBe(false)

    // "确定有" / "确定没有" on present/absent carrying unknownKind rejected
    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: baseQuestion.quickOptions.map(opt => (
          opt.id === 'opt-yes'
            ? { ...opt, labelZh: '确定有', unknownKind: 'cannot-recall' as const }
            : opt
        )),
      }],
    }).success).toBe(false)

    expect(diseasePackPreVisitQuestionsSectionSchema.safeParse({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: baseQuestion.quickOptions.map(opt => (
          opt.id === 'opt-no'
            ? { ...opt, labelZh: '确定没有', unknownKind: 'not-tested' as const }
            : opt
        )),
      }],
    }).success).toBe(false)
  })

  it('rejects pre-visit leaks from pack title, diagnosis vocabulary nodes, and recognition-card-only disease names while allowing symptom terms', () => {
    const baseQuestion = buildValidPreVisitQuestions()[0]!

    // Symptom vocabulary term ("胸痛") is explicitly allowed in pre-visit questions
    expect(diseasePackSchema.safeParse(buildFullPack()).success).toBe(true)

    // Prompt leaks canonical disease name from diagnosis vocabulary node ("冠状动脉粥样硬化性心脏病")
    const leakedCanonicalName = diseasePackSchema.safeParse(buildFullPack({
      preVisitQuestions: [{
        ...baseQuestion,
        promptZh: '您患过冠状动脉粥样硬化性心脏病吗？',
      }],
    }))
    expect(leakedCanonicalName.success).toBe(false)
    if (!leakedCanonicalName.success) {
      expect(leakedCanonicalName.error.issues.some(i => i.path.join('.') === 'preVisitQuestions.0.promptZh')).toBe(true)
    }

    // Prompt leaks base disease name ("糖尿病") from "2 型糖尿病" pack title / diagnosis vocabulary
    const t2dmLeak = diseasePackSchema.safeParse(buildFullPack({
      conceptVocabulary: {
        mappings: [],
        nodes: [{
          code: 'syn-t2dm-dx',
          displayZh: '2 型糖尿病',
          domain: 'diagnosis',
          layer: 'disease-pack',
          packId: 'synthetic-cardio-pack',
          parentCode: null,
          synonyms: ['糖尿病', 'T2DM'],
        }],
        version: '1.0.0',
      },
      manifest: buildBaseManifest({
        titleEn: 'Type 2 Diabetes Renal Function Medication Care',
        titleZh: '2 型糖尿病肾功能用药专病包',
      }),
      preVisitQuestions: [{
        ...baseQuestion,
        promptZh: '您有糖尿病吗？',
      }],
    }))
    expect(t2dmLeak.success).toBe(false)
    if (!t2dmLeak.success) {
      expect(t2dmLeak.error.issues.some(i => i.path.join('.') === 'preVisitQuestions.0.promptZh')).toBe(true)
    }

    // Quick option leaks pack disease name
    const leakedOption = diseasePackSchema.safeParse(buildFullPack({
      preVisitQuestions: [{
        ...baseQuestion,
        quickOptions: baseQuestion.quickOptions.map(opt => (
          opt.id === 'opt-yes' ? { ...opt, labelZh: '曾确诊冠心病' } : opt
        )),
      }],
    }))
    expect(leakedOption.success).toBe(false)
    if (!leakedOption.success) {
      expect(leakedOption.error.issues.some(i => i.path.join('.') === 'preVisitQuestions.0.quickOptions.0.labelZh')).toBe(true)
    }

    // Recognition-card-ONLY disease name & acronym: manifest title does NOT mention "家族性乳糜微粒血症" or "FCS"
    const buildRecognitionOnlyBaseline = (questionOverride?: Record<string, unknown>) => buildFullPack({
      conceptVocabulary: undefined,
      followUpProtocols: [],
      knowledgeSnapshots: [],
      manifest: buildBaseManifest({
        exclusiveSlots: [],
        id: 'synthetic-lipid-screening',
        packType: 'recognition',
        titleEn: 'Lipid Phenotype Screening Pack',
        titleZh: '血脂表型筛查识别专病包',
      }),
      preVisitQuestions: [{
        ...baseQuestion,
        promptZh: '您既往体检是否多次发现甘油三酯明显升高？',
        ...questionOverride,
      }],
      readinessTasks: [],
      recognitionCard: {
        differentialPackIds: [],
        diseaseNameZh: '家族性乳糜微粒血症（FCS）',
        escalationGuidanceZh: '建议专科转诊。',
        id: 'fcs-card',
        summaryZh: '识别摘要',
        titleZh: '疑似罕见脂质代谢表型提示',
      },
      safetyDeclarations: [],
      stages: [],
      summaryBlocks: [],
    })

    // Neutral baseline MUST pass first
    expect(diseasePackSchema.safeParse(buildRecognitionOnlyBaseline()).success).toBe(true)

    // Prompt leaking recognition-card-only diseaseNameZh rejected at exact path
    const recPromptLeak = diseasePackSchema.safeParse(buildRecognitionOnlyBaseline({
      promptZh: '您家中有人患过家族性乳糜微粒血症吗？',
    }))
    expect(recPromptLeak.success).toBe(false)
    if (!recPromptLeak.success) {
      expect(recPromptLeak.error.issues.some(i => i.path.join('.') === 'preVisitQuestions.0.promptZh')).toBe(true)
    }

    // Prompt leaking recognition-card-only acronym ("FCS") rejected at exact path
    const recAcronymLeak = diseasePackSchema.safeParse(buildRecognitionOnlyBaseline({
      promptZh: '您以前做过 FCS 相关基因检查吗？',
    }))
    expect(recAcronymLeak.success).toBe(false)
    if (!recAcronymLeak.success) {
      expect(recAcronymLeak.error.issues.some(i => i.path.join('.') === 'preVisitQuestions.0.promptZh')).toBe(true)
    }

    // Quick option leaking recognition-card-only diseaseNameZh rejected at exact path
    const recOptionLeak = diseasePackSchema.safeParse(buildRecognitionOnlyBaseline({
      quickOptions: baseQuestion.quickOptions.map(opt => (
        opt.id === 'opt-yes' ? { ...opt, labelZh: '曾确诊家族性乳糜微粒血症' } : opt
      )),
    }))
    expect(recOptionLeak.success).toBe(false)
    if (!recOptionLeak.success) {
      expect(recOptionLeak.error.issues.some(i => i.path.join('.') === 'preVisitQuestions.0.quickOptions.0.labelZh')).toBe(true)
    }
  })

  it('validates follow-up protocol stage references (including stageless recognition packs), collection/derived input consistency, and abnormality thresholds', () => {
    const baseProtocol = buildValidFollowUpProtocols()[0]!

    // Unknown mandatoryInPersonTimepointIds
    expect(diseasePackFollowUpProtocolsSectionSchema.safeParse({
      followUpProtocols: [{ ...baseProtocol, mandatoryInPersonTimepointIds: ['t-plus-999'] }],
    }).success).toBe(false)

    // Numeric comparison operator missing thresholdValue
    expect(diseasePackFollowUpProtocolsSectionSchema.safeParse({
      followUpProtocols: [{
        ...baseProtocol,
        abnormalityRules: [{
          conceptCode: '8480-6',
          id: 'rule-missing-threshold',
          inputSource: { collectionItemIds: ['t14-sbp'], kind: 'collection-items' },
          operator: 'gt',
          rationaleZh: '缺少数值阈值',
          severity: 'same-day-manual',
        }],
      }],
    }).success).toBe(false)

    // Abnormality rule referencing unknown collectionItemId rejected
    expect(diseasePackFollowUpProtocolsSectionSchema.safeParse({
      followUpProtocols: [{
        ...baseProtocol,
        abnormalityRules: [{
          conceptCode: '8480-6',
          id: 'rule-bad-item',
          inputSource: { collectionItemIds: ['nonexistent-item'], kind: 'collection-items' },
          operator: 'gte',
          rationaleZh: '引用不存在的采集项',
          severity: 'routine',
          thresholdValue: 140,
        }],
      }],
    }).success).toBe(false)

    // Abnormality rule with conceptCode mismatching referenced collectionItem rejected
    expect(diseasePackFollowUpProtocolsSectionSchema.safeParse({
      followUpProtocols: [{
        ...baseProtocol,
        abnormalityRules: [{
          conceptCode: '13457-7',
          id: 'rule-concept-mismatch',
          inputSource: { collectionItemIds: ['t14-sbp'], kind: 'collection-items' },
          operator: 'gte',
          rationaleZh: '概念编码与所引用采集项不一致',
          severity: 'routine',
          thresholdValue: 3.4,
        }],
      }],
    }).success).toBe(false)

    // Derived input referencing uncollected source concept rejected
    expect(diseasePackFollowUpProtocolsSectionSchema.safeParse({
      followUpProtocols: [{
        ...baseProtocol,
        derivedInputs: [{
          id: 'derived-egfr',
          labelZh: '缺少上游采集概念的派生输入',
          operatorId: 'ckd-epi-2021',
          operatorVersion: 1,
          outputConceptCode: 'ckd-epi-2021-egfr',
          sourceCollectionConceptCodes: ['UNCOLLECTED-CODE'],
        }],
      }],
    }).success).toBe(false)

    // Abnormality rule referencing undeclared derivedInputId rejected
    expect(diseasePackFollowUpProtocolsSectionSchema.safeParse({
      followUpProtocols: [{
        ...baseProtocol,
        derivedInputs: [],
      }],
    }).success).toBe(false)

    // Unknown applicableStageIds on full pack rejected
    expect(diseasePackSchema.safeParse(buildFullPack({
      followUpProtocols: [{ ...baseProtocol, applicableStageIds: ['nonexistent-stage'] }],
    })).success).toBe(false)

    // Stageless recognition pack declaring a follow-up protocol referencing any stageId MUST be rejected
    const stagelessPackWithFollowUp = diseasePackSchema.safeParse(buildFullPack({
      conceptVocabulary: undefined,
      knowledgeSnapshots: [],
      manifest: buildBaseManifest({
        exclusiveSlots: [],
        id: 'synthetic-rec-no-stages',
        packType: 'recognition',
        titleEn: 'Stageless Recognition Pack',
        titleZh: '无阶段识别专病包',
      }),
      preVisitQuestions: [],
      readinessTasks: [],
      recognitionCard: {
        differentialPackIds: [],
        escalationGuidanceZh: '建议转诊。',
        id: 'rec-card',
        summaryZh: '摘要',
        titleZh: '识别提示',
      },
      safetyDeclarations: [],
      stages: [],
      summaryBlocks: [],
    }))
    expect(stagelessPackWithFollowUp.success).toBe(false)
    if (!stagelessPackWithFollowUp.success) {
      expect(
        stagelessPackWithFollowUp.error.issues.some(i => i.path.join('.') === 'followUpProtocols.0.applicableStageIds'),
      ).toBe(true)
    }
  })

  it('validates all four safety declaration kinds and enforces citationClaimId & anchor match against pack knowledgeSnapshots', () => {
    const allFourKinds = [
      ...buildValidSafetyDeclarations(),
      {
        anchor: VALID_CLAIM_ANCHOR,
        applicabilityCondition: {
          category: 'diagnosis' as const,
          itemCodePattern: '^I25',
          kind: 'fact' as const,
          presence: 'present' as const,
          requireEligible: true,
        },
        citationClaimId: 'claim-contrast-limit',
        id: 'contra-contrast',
        kind: 'contraindication' as const,
        rationaleZh: '重度肾损禁忌高负荷含碘对比剂',
        severity: 'absolute' as const,
        targetConceptCodes: ['contrast'],
      },
      {
        actionCode: 'high-volume-iodinated-contrast',
        anchor: VALID_CLAIM_ANCHOR,
        applicabilityCondition: {
          category: 'diagnosis' as const,
          itemCodePattern: '^I25',
          kind: 'fact' as const,
          presence: 'present' as const,
          requireEligible: true,
        },
        citationClaimId: 'claim-contrast-limit',
        id: 'forbid-excess-contrast',
        kind: 'forbidden-action' as const,
        rationaleZh: '禁止超比值给予含碘对比剂',
      },
      {
        anchor: VALID_CLAIM_ANCHOR,
        applicabilityCondition: {
          category: 'diagnosis' as const,
          itemCodePattern: '^I25',
          kind: 'fact' as const,
          presence: 'present' as const,
          requireEligible: true,
        },
        citationClaimId: 'claim-contrast-limit',
        conceptCode: 'contrast-to-egfr-ratio',
        id: 'redline-contrast-ratio',
        kind: 'red-line-threshold' as const,
        operator: 'gt' as const,
        rationaleZh: '对比剂与 eGFR 比值超过 3.7 触发红线',
        thresholdValue: 3.7,
        tightenDirection: 'lower-is-stricter' as const,
        unit: 'ratio',
      },
    ]
    expect(diseasePackSchema.safeParse(buildFullPack({ safetyDeclarations: allFourKinds })).success).toBe(true)

    // Unknown citationClaimId rejected
    expect(diseasePackSchema.safeParse(buildFullPack({
      safetyDeclarations: [{
        ...buildValidSafetyDeclarations()[0],
        citationClaimId: 'unknown-claim-id',
      }],
    })).success).toBe(false)

    // Mismatched anchor (e.g., forged sha256 or page) rejected
    expect(diseasePackSchema.safeParse(buildFullPack({
      safetyDeclarations: [{
        ...buildValidSafetyDeclarations()[0],
        anchor: { ...VALID_CLAIM_ANCHOR, sha256: SHA_B },
      }],
    })).success).toBe(false)
  })
})
