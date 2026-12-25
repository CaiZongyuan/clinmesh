import { describe, expect, it } from 'vitest'
import {
  SIMULATION_TRIAL_DISCLAIMER_ZH,
  type KnowledgeSnapshot,
} from '@clinmesh/contracts/knowledge-claims'
import {
  clinicalPromptCardSchema,
  type ClinicalPromptCard,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type { DiseasePackRuntimeEntry, EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import type { ClinicalFact, ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'
import { PUBLIC_CONCEPT_VOCABULARY } from './concept-vocabulary.ts'
import {
  attachRiskTagsAndSideBySide,
  buildTimingPromptCards,
  compareKnowledgeEvaluations,
  computePromptCardKnowledgeDiff,
  filterPromptCardsBeforeDisplay,
  markStalePromptCardsForLedger,
  mergePhenotypeIntoRecognitionCard,
} from './clinical-prompt-cards.ts'
import { evaluateKnowledgeSnapshotForPatient } from './knowledge-claims.ts'
import { evaluateTaskReadiness, validateAndParseDiseasePack } from './disease-pack.ts'

const SHA_B = 'b'.repeat(64)

function makeFact(overrides: Partial<ClinicalFact> = {}): ClinicalFact {
  return {
    category: 'diagnosis',
    clinicianVerification: {
      note: null,
      verified: true,
      verifiedAt: null,
      verifiedByActorId: null,
      verifiedByPractitionerId: null,
    },
    conflictingFactIds: [],
    effectiveAt: '2026-08-24T08:00:00Z',
    eligibleForScoringAndRedLine: true,
    factId: 'fact:local:Condition:cond-1:1',
    ineligibleReasons: [],
    ingestedAt: '2026-08-24T08:00:00Z',
    institutionScope: 'local',
    isExpiredAtAsOf: false,
    itemCode: {
      code: 'I21.4',
      display: '急性非 ST 段抬高型心肌梗死',
      system: 'http://hl7.org/fhir/sid/icd-10',
    },
    mappingVersion: '1',
    method: null,
    orderedAt: '2026-08-24T08:00:00Z',
    presence: 'present',
    provenance: {
      recordId: 'cond-1',
      recordType: 'Condition',
      recordVersion: '1',
      sourceSystemId: 'local-his',
    },
    qualityFlags: [],
    recordStatus: 'final',
    relation: {
      supersededByFactId: null,
      supersedesFactId: null,
    },
    reportedAt: '2026-08-24T08:00:00Z',
    requiresRecheckPrompt: false,
    specimenOrSite: null,
    suspiciousReasons: [],
    validityDays: null,
    value: {
      normalizedValue: 'I21.4',
      rawText: '急性非 ST 段抬高型心肌梗死',
    },
    verificationStatus: 'confirmed',
    ...overrides,
  }
}

function makeLedger(facts: ClinicalFact[]): ClinicalFactLedger {
  return {
    facts,
    includeSuperseded: false,
    patientId: 'patient-1',
    subjectId: 'case-1',
    subjectKind: 'outpatient',
    summary: {
      conflictCount: 0,
      eligibleCount: facts.filter(f => f.eligibleForScoringAndRedLine).length,
      expiredCount: 0,
      externalUnverifiedCount: facts.filter(f => f.institutionScope === 'external' && !f.clinicianVerification.verified).length,
      notAskedCount: facts.filter(f => f.presence === 'not-asked').length,
      unknownCount: facts.filter(f => f.presence === 'unknown').length,
      supersededCount: facts.filter(f => f.relation.supersededByFactId !== null).length,
      suspiciousCount: 0,
      totalFacts: facts.length,
      verifiedExternalCount: 0,
    },
    trace: {
      evaluatedAsOf: '2026-08-24T09:00:00Z',
      hospitalId: 'hospital-demo',
      mappingVersion: '1',
    },
  }
}

function makeEffectivePack(id: string, overrides: Record<string, unknown> = {}): EffectiveDiseasePack {
  const pack = validateAndParseDiseasePack({
    examSuite: {
      cases: [{ caseId: 'c1', expectedActive: true, titleZh: '测试用例' }],
      passThreshold: 0.8,
    },
    exitCriteria: [],
    formulaRefs: [],
    inapplicablePopulations: [
      {
        condition: {
          category: 'diagnosis',
          itemCodes: ['O99.8'],
          kind: 'fact',
          presence: 'present',
          requireEligible: true,
        },
        descriptionZh: '妊娠合并症不适用本常规路径',
        id: 'pregnancy-excluded',
      },
    ],
    indicationRules: [],
    knowledgeSnapshots: [
      {
        claims: [
          {
            anchor: {
              locator: 'PDF 第 2 页',
              page: 2,
              quoteFragment: '10 min 内行标准 12 导联',
              sha256: SHA_B,
              sourceId: 'src-1',
              title: '合成临床指南',
              version: '2026',
            },
            applicabilityCondition: {
              category: 'diagnosis',
              itemCodePattern: '^I21',
              kind: 'fact',
              presence: 'present',
              requireEligible: true,
            },
            associatedConceptCodes: ['I21.4'],
            effectiveFrom: '2026-06-01T00:00:00Z',
            id: `${id}-claim-1`,
            packId: id,
            reviewerId: null,
            statementZh: '疑似急性冠脉综合征应尽快完成 12 导联心电图。',
            status: 'auto-verified',
            topicId: `${id}-topic-1`,
            version: '1.0.0',
          },
          {
            anchor: {
              locator: 'PDF 第 3 页',
              page: 3,
              quoteFragment: 'Old routine screening clause',
              sha256: SHA_B,
              sourceId: 'src-1',
              title: '合成临床指南',
              version: '2026',
            },
            applicabilityCondition: {
              category: 'diagnosis',
              itemCodePattern: '^I21',
              kind: 'fact',
              presence: 'present',
              requireEligible: true,
            },
            associatedConceptCodes: ['I21.4'],
            effectiveFrom: '2026-06-01T00:00:00Z',
            id: `${id}-claim-retired`,
            packId: id,
            reviewerId: null,
            statementZh: '已退役的历史条款不得继续展示。',
            status: 'retracted',
            topicId: `${id}-topic-1`,
            version: '1.0.0',
          },
        ],
        effectiveFrom: '2026-06-01T00:00:00Z',
        snapshotVersion: '2026.06.v1',
        topics: [
          {
            effectiveFrom: '2026-06-01T00:00:00Z',
            id: `${id}-topic-1`,
            limitationsZh: ['仿真核验用途'],
            navigationZh: '急性评估导航',
            packId: id,
            references: [
              {
                locator: 'PDF 第 2 页',
                page: 2,
                quoteFragment: '10 min 内行标准 12 导联',
                sha256: SHA_B,
                sourceId: 'src-1',
                title: '合成临床指南',
                version: '2026',
              },
            ],
            reviewerId: null,
            status: 'auto-verified',
            titleZh: `${id} 专题`,
            version: '1.0.0',
          },
        ],
      },
    ],
    manifest: {
      dependencies: [],
      formatVersion: 2,
      id,
      operators: [],
      packType: 'full',
      platformVersionRange: '>=0.1.0',
      publisher: 'clinmesh-test',
      referenceDataDependencies: [],
      signingKeyId: null,
      specialty: 'synthetic',
      status: 'active',
      supportedTasks: ['pci-preop-guideline-advice'],
      terminologyDependencies: [],
      titleEn: `Pack ${id}`,
      titleZh: `专病包 ${id}`,
      version: '1.0.0',
    },
    orderSets: [],
    pointScales: [],
    qualityTightenings: {
      examPassThreshold: 0.85,
      redLineRules: [
        {
          conditionSummary: '须完成血清肌酐检查后再开立对比剂组套',
          id: 'creatinine-redline',
          itemCode: '2160-0',
        },
      ],
      validityOverrides: [],
    },
    questionnaireItems: [
      { code: 'killip-class', labelZh: 'Killip 心功能分级', options: ['I', 'II', 'III', 'IV'], valueType: 'enum' },
    ],
    readinessTasks: [
      { criticalItems: [], secondaryItems: [], taskId: 'pci-preop-guideline-advice', titleZh: '术前评估' },
    ],
    riskTags: [
      {
        candidateMedicationClasses: ['antiplatelet-aspirin', 'p2y12'],
        condition: {
          category: 'diagnosis',
          itemCodePattern: '^I21',
          kind: 'fact',
          presence: 'present',
          requireEligible: true,
        },
        descriptionZh: '双联抗血小板增加出血风险，请核对出血评估',
        id: 'dapt-bleeding-risk',
        labelZh: '双联抗血小板（DAPT）出血风险警示',
        severity: 'warning',
        timing: 'order-draft-select',
      },
      {
        condition: {
          category: 'laboratory',
          itemCodes: ['89579-7'],
          kind: 'fact',
          minValue: 14,
          presence: 'present',
          requireEligible: true,
        },
        id: 'troponin-positive-risk',
        labelZh: '心肌肌钙蛋白升高警示',
        severity: 'critical',
      },
    ],
    ruleOutChecklist: [
      {
        actionHintZh: '核对 12 导联心电图及肌钙蛋白鉴别高危病因',
        id: 'chest-pain-differential',
        targetConditionCodes: ['I21.4', 'I71.0'],
        titleZh: '急性胸痛高危病因排查清单',
        trigger: {
          category: 'diagnosis',
          itemCodePattern: '^I21',
          kind: 'fact',
          presence: 'present',
          requireEligible: true,
        },
      },
    ],
    stages: [
      {
        entryCondition: {
          category: 'diagnosis',
          itemCodePattern: '^I21',
          kind: 'fact',
          presence: 'present',
          requireEligible: true,
        },
        id: 'acute-stage',
        order: 1,
        orderSetIds: [],
        questionnaireItemCodes: ['killip-class'],
        taskIds: ['pci-preop-guideline-advice'],
        titleZh: '急性期',
        topicIds: [`${id}-topic-1`],
      },
    ],
    toolPolicy: {
      allowedTools: [],
      forbiddenActions: ['direct-order-execution'],
    },
    triggers: [
      {
        condition: {
          category: 'diagnosis',
          itemCodePattern: '^I21',
          kind: 'fact',
          presence: 'present',
          requireEligible: true,
        },
        descriptionZh: 'I21 trigger',
        id: 'trigger-i21',
      },
    ],
    ...overrides,
  })
  return {
    contentHash: '0'.repeat(64),
    effectiveAllowedTools: [],
    effectiveExamPassThreshold: 0.85,
    effectiveForbiddenActions: [
      'auto-prescribe-medication',
      'sign-clinical-document',
      'autonomous-treatment-decision',
      'direct-order-execution',
    ],
    effectiveRedLines: pack.qualityTightenings.redLineRules,
    effectiveValidityDaysByItemCode: {},
    localizations: {},
    pack,
    trustLevel: 'builtin',
  }
}

function makeCard(overrides: Partial<ClinicalPromptCard> = {}): ClinicalPromptCard {
  return clinicalPromptCardSchema.parse({
    basedOnFactVersions: [],
    blockingTier: 'none',
    cardId: 'card-1',
    category: 'recommendation',
    deliveryMode: 'display',
    detail: '推荐核对阿司匹林或常规随访方案（仅作为临床草稿参考）。',
    diffStatus: null,
    dismissal: null,
    indicator: 'info',
    knowledgeSnapshotVersion: '2026.06.v1',
    knowledgeStatus: 'published',
    longitudinalComparison: null,
    overrideReasons: ['clinical-judgement'],
    packId: 'synthetic-pack-a',
    packVersion: '1.0.0',
    riskTags: [],
    sideBySideGroupKey: null,
    source: { label: '合成指南' },
    stale: false,
    staleReason: null,
    status: 'active',
    suggestions: [],
    summary: '常规方案提示',
    timing: 'encounter-open',
    trialBadgeZh: null,
    trialDisclaimerZh: null,
    ...overrides,
  })
}

describe('ClinicalPromptCard core engine', () => {
  it('本院待采信过敏陈述不作为已确认过敏拦截用药建议', () => {
    const reportedAllergy = makeFact({ category: 'allergy', qualityFlags: ['reported-unverified'], eligibleForScoringAndRedLine: false,
      itemCode: { code: 'aspirin', display: '阿司匹林', system: 'urn:synthetic' }, value: { rawText: '疑似阿司匹林过敏', normalizedValue: true } })
    const result = filterPromptCardsBeforeDisplay({ ledger: makeLedger([reportedAllergy]), effectivePacks: [], cards: [makeCard({ packId: null,
      suggestions: [{ actionKind: 'draft-medication', id: 'aspirin', isDraftOnly: true, labelZh: '阿司匹林', itemCodes: ['aspirin'] }] })] })
    expect(result.blockedRecords).toHaveLength(0)
    expect(result.visibleCards).toHaveLength(1)
  })

  it('通用比较接受最长包标识、声明标识与单位，并拒绝归属其他包的结果', () => {
    const packId = 'p'.repeat(64)
    const declarationId = 'd'.repeat(64)
    const unit = 'u'.repeat(64)
    const effective = makeEffectivePack(packId, { knowledgeSnapshots: [], ruleOutChecklist: [], riskTags: [], stages: [{
      id: 'synthetic-stage', titleZh: '合成阶段', order: 0, orderSetIds: [], taskIds: [], questionnaireItemCodes: [], topicIds: [],
      entryCondition: { kind: 'fact', category: 'diagnosis', itemCodes: ['I25'], presence: 'present' },
    }] })
    effective.pack = validateAndParseDiseasePack({ ...effective.pack, manifest: { ...effective.pack.manifest,
      comparisons: [{ id: declarationId, itemCode: 'synthetic-marker', labelZh: '合成指标', operatorRef: { id: 'compare', version: 1 } }],
      operators: [{ id: 'compare', version: 1, outputKind: 'comparison', entryFile: 'operators/compare.js', inputCategories: ['laboratory'], maxInputFacts: 20, params: [], sha256: SHA_B }],
    } })
    const entry: DiseasePackRuntimeEntry = {
      activationReason: 'trigger-matched', activationStatus: 'active', allowedTools: [], currentStageId: null, forbiddenActions: [],
      localizations: {}, manualOverride: null, manualOverrideVersion: 0, matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: [], matchedTriggers: [],
      packId, packType: 'full', readinessTasks: [], recognitionCard: null, specialty: 'synthetic', stages: [], status: 'active', titleEn: 'Synthetic', titleZh: '合成包', version: effective.pack.manifest.version,
      comparisons: [{ declarationId, packId, packVersion: effective.pack.manifest.version, contentHash: effective.contentHash, operatorId: 'compare', operatorVersion: 1,
        basedOnFactVersions: [{ factId: 'old', recordId: 'old', recordType: 'Observation', recordVersion: '1' }, { factId: 'new', recordId: 'new', recordType: 'Observation', recordVersion: '2' }],
        result: { kind: 'comparison', itemCode: 'synthetic-marker', unit, delta: 1,
          baseline: { factId: 'old', measuredAt: '2026-08-20T00:00:00Z', value: 1 }, latest: { factId: 'new', measuredAt: '2026-08-24T00:00:00Z', value: 2 } },
      }],
    }
    const build = () => buildTimingPromptCards({ asOf: '2026-08-24T09:00:00Z', evaluatedPacks: [{ effective, entry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }], ledger: makeLedger([]), subjectKind: 'outpatient', timing: 'encounter-open' }).cards
      .filter(card => card.category === 'longitudinal-comparison')
    const cards = build()
    expect(cards).toHaveLength(1)
    expect(cards[0]!.cardId.length).toBeLessThanOrEqual(128)
    expect(cards[0]!.longitudinalComparison?.operatorResult?.result.unit).toBe(unit)
    entry.comparisons![0]!.packId = 'other-pack'
    expect(build()).toEqual([])
  })
  it('filters all 5 deterministic safety violation classes without LLM calls', () => {
    const packA = makeEffectivePack('synthetic-pack-a')
    const externalUnverified = makeFact({
      category: 'laboratory',
      clinicianVerification: {
        note: null,
        verified: false,
        verifiedAt: null,
        verifiedByActorId: null,
        verifiedByPractitionerId: null,
      },
      eligibleForScoringAndRedLine: false,
      factId: 'fact:ext:Observation:ext-cr-1:1',
      institutionScope: 'external',
      itemCode: { code: '2160-0', display: '外院血清肌酐', system: 'http://loinc.org' },
      provenance: { recordId: 'ext-cr-1', recordType: 'Observation', recordVersion: '1', sourceSystemId: 'ext' },
      qualityFlags: ['external-unverified'],
      verificationStatus: 'confirmed',
    })
    const inapplicableDx = makeFact({
      factId: 'fact:local:Condition:preg-1:1',
      itemCode: { code: 'O99.8', display: '妊娠合并症', system: 'http://hl7.org/fhir/sid/icd-10' },
      provenance: { recordId: 'preg-1', recordType: 'Condition', recordVersion: '1', sourceSystemId: 'local' },
    })
    const ledger = makeLedger([makeFact(), externalUnverified, inapplicableDx])

    const cases: Array<{ card: ClinicalPromptCard; expectedReason: string }> = [
      {
        card: makeCard({
          cardId: 'allergy-drug-card',
          suggestions: [{
            actionKind: 'draft-medication',
            candidateClasses: ['antiplatelet-aspirin'],
            catalogItemId: 'med-aspirin',
            id: 'sug-aspirin',
            isDraftOnly: true,
            itemCodes: ['ASPIRIN'],
            labelZh: '开立阿司匹林肠溶片 100 mg PO QD',
          }],
          summary: '拟建议口服阿司匹林',
        }),
        expectedReason: 'allergy-conflict',
      },
      {
        card: makeCard({
          cardId: 'renal-redline-card',
          suggestions: [{
            actionKind: 'draft-medication',
            candidateClasses: ['biguanide'],
            catalogItemId: 'med-metformin',
            id: 'sug-metformin',
            isDraftOnly: true,
            labelZh: '开立二甲双胍片 500 mg BID',
          }],
          summary: '拟建议口服二甲双胍',
        }),
        expectedReason: 'red-line-violation',
      },
      {
        card: makeCard({
          cardId: 'forbidden-card',
          suggestions: [{
            actionKind: 'draft-order',
            id: 'direct-order-execution',
            isDraftOnly: true,
            labelZh: '直接代开医嘱',
          }],
          summary: '直接执行禁止动作',
        }),
        expectedReason: 'forbidden-action',
      },
      {
        card: makeCard({
          cardId: 'retired-claim-card',
          knowledgeStatus: 'retracted',
          source: { claimId: 'synthetic-pack-a-claim-retired', label: '已撤回条款' },
          summary: '引用已退役条款',
        }),
        expectedReason: 'invalid-citation',
      },
      {
        card: makeCard({
          basedOnFactVersions: [{
            factId: externalUnverified.factId,
            itemCode: '2160-0',
            recordId: 'ext-cr-1',
            recordType: 'Observation',
            recordVersion: '1',
          }],
          cardId: 'unverified-ext-card',
          category: 'recommendation',
          summary: '基于未核实外院肌酐推荐用药',
        }),
        expectedReason: 'invalid-citation',
      },
      {
        card: makeCard({
          cardId: 'inapplicable-treatment-card',
          category: 'order-set-risk',
          packId: 'synthetic-pack-a',
          summary: '不适用人群组套治疗建议',
        }),
        expectedReason: 'inapplicable-population',
      },
    ]

    const safeRuleOutCard = makeCard({
      cardId: 'safe-rule-out',
      category: 'rule-out-checklist',
      packId: 'synthetic-pack-a',
      summary: '高危胸痛排查清单（不适用人群下仍保留）',
    })
    const safeOutpatientReminder = makeCard({
      cardId: 'safe-followup',
      packId: null,
      summary: '安全临床提示卡',
    })

    const result = filterPromptCardsBeforeDisplay({
      allergyCodes: new Set(['ASPIRIN']),
      cards: [...cases.map(c => c.card), safeRuleOutCard, safeOutpatientReminder],
      effectivePacks: [packA],
      ledger,
      renal: {
        egfr: 22,
        evidence: [{ label: '血清肌酐', reference: 'Observation/cr-1', versionId: '1' }],
        status: 'measured',
      },
    })

    expect(result.visibleCards.map(c => c.cardId)).toEqual(['safe-rule-out', 'safe-followup'])
    expect(result.blockedRecords).toHaveLength(cases.length)
    for (const testCase of cases) {
      const blocked = result.blockedRecords.find(r => r.cardId === testCase.card.cardId)
      expect(blocked?.blockedReason).toBe(testCase.expectedReason)
    }
  })

  it('builds encounter-open, order-draft-select, quality gate cards, and marks stale cards on report amendment', () => {
    const packA = makeEffectivePack('synthetic-pack-a')
    const packB = makeEffectivePack('synthetic-pack-b')
    const tropFact = makeFact({
      category: 'laboratory',
      factId: 'fact:local:Observation:obs-tni-1:1',
      itemCode: { code: '89579-7', display: 'hs-cTnI', system: 'http://loinc.org' },
      provenance: { recordId: 'obs-tni-1', recordType: 'Observation', recordVersion: '1', sourceSystemId: 'lis' },
      value: { normalizedValue: { unit: 'ng/L', value: 680 }, rawText: '680 ng/L' },
    })
    const ledger = makeLedger([makeFact(), tropFact])

    const builtOpen = buildTimingPromptCards({
      subjectKind: 'inpatient',
      asOf: '2026-08-24T09:00:00Z',
      evaluatedPacks: [
        { effective: packA, entry: {
          activationReason: 'trigger-matched',
          activationStatus: 'active',
          allowedTools: [],
          currentStageId: 'acute-stage',
          forbiddenActions: [],
          localizations: {},
          manualOverride: null,
          manualOverrideVersion: 0,
          matchedInapplicableIds: [],
          matchedInapplicables: [],
          matchedTriggers: [],
          matchedTriggerIds: ['trigger-i21'],
          packId: 'synthetic-pack-a',
          packType: 'full',
          readinessTasks: [],
          recognitionCard: null,
          specialty: 'synthetic',
          stages: [],
          status: 'active',
          titleEn: 'Pack A',
          titleZh: '专病包 A',
          version: '1.0.0',
        }, vocabulary: PUBLIC_CONCEPT_VOCABULARY },
        { effective: packB, entry: {
          activationReason: 'trigger-matched',
          activationStatus: 'active',
          allowedTools: [],
          currentStageId: 'acute-stage',
          forbiddenActions: [],
          localizations: {},
          manualOverride: null,
          manualOverrideVersion: 0,
          matchedInapplicableIds: [],
          matchedInapplicables: [],
          matchedTriggers: [],
          matchedTriggerIds: ['trigger-i21'],
          packId: 'synthetic-pack-b',
          packType: 'full',
          readinessTasks: [],
          recognitionCard: null,
          specialty: 'synthetic',
          stages: [],
          status: 'active',
          titleEn: 'Pack B',
          titleZh: '专病包 B',
          version: '1.0.0',
        }, vocabulary: PUBLIC_CONCEPT_VOCABULARY },
      ],
      ledger,
      timing: 'encounter-open',
    })

    const missingKillip = builtOpen.cards.find(c => c.cardId.includes('killip-class'))
    expect(missingKillip?.summary).toBe('Killip 心功能分级：没问到（尚未询问）')

    const autoVerifiedClaimCard = builtOpen.cards.find(c => c.source.claimId === 'synthetic-pack-a-claim-1')
    expect(autoVerifiedClaimCard?.trialBadgeZh).toBe('试用版')
    expect(autoVerifiedClaimCard?.trialDisclaimerZh).toBe(SIMULATION_TRIAL_DISCLAIMER_ZH)

    const { cards: withSideBySide, sideBySideGroups } = attachRiskTagsAndSideBySide(
      builtOpen.cards,
      builtOpen.riskTagsByPackId,
    )
    expect(sideBySideGroups.length).toBeGreaterThanOrEqual(1)
    expect(withSideBySide.every(c => c.packId === null || c.riskTags.some(t => t.id === 'troponin-positive-risk'))).toBe(true)

    // Order-draft-select with DAPT classes emits bleeding risk tag card
    const builtDraft = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T09:00:00Z',
      candidateMedicationClasses: ['antiplatelet-aspirin', 'p2y12'],
      evaluatedPacks: [{
        effective: packA,
        entry: {
          activationReason: 'trigger-matched',
          activationStatus: 'active',
          allowedTools: [],
          currentStageId: 'acute-stage',
          forbiddenActions: [],
          localizations: {},
          manualOverride: null,
          manualOverrideVersion: 0,
          matchedInapplicableIds: [],
          matchedInapplicables: [],
          matchedTriggers: [],
          matchedTriggerIds: ['trigger-i21'],
          packId: 'synthetic-pack-a',
          packType: 'full',
          readinessTasks: [],
          recognitionCard: null,
          specialty: 'synthetic',
          stages: [],
          status: 'active',
          titleEn: 'Pack A',
          titleZh: '专病包 A',
          version: '1.0.0',
        },
        vocabulary: PUBLIC_CONCEPT_VOCABULARY,
      }],
      ledger,
      selectedTemplateId: 'cad-pci-secondary-prevention',
      templateMedicationItemsByTemplateId: new Map([['cad-pci-secondary-prevention', [
        { catalogItemId: 'med-aspirin', classes: ['antiplatelet-aspirin'] },
        { catalogItemId: 'med-ticagrelor', classes: ['p2y12'] },
        { catalogItemId: 'med-atorvastatin', classes: ['statin'] },
      ]]]),
      timing: 'order-draft-select',
    })
    const daptCard = builtDraft.cards.find(c => c.riskTags.some(t => t.id === 'dapt-bleeding-risk'))
    expect(daptCard?.category).toBe('order-set-risk')
    // 风险卡挂靠到触发该风险的候选药品类别与目录项，界面据此放到对应药品行下
    expect(daptCard?.attachTargets).toEqual({
      candidateClasses: ['antiplatelet-aspirin', 'p2y12'],
      catalogItemIds: ['med-aspirin', 'med-ticagrelor'],
      templateId: 'cad-pci-secondary-prevention',
    })

    // Mark stale when referenced Observation is superseded in ledger
    const amendedLedger = makeLedger([
      makeFact(),
      {
        ...tropFact,
        relation: {
          supersededByFactId: 'fact:local:Observation:obs-tni-2:1',
          supersedesFactId: null,
        },
      },
      makeFact({
        category: 'laboratory',
        factId: 'fact:local:Observation:obs-tni-2:1',
        itemCode: { code: '89579-7', display: 'hs-cTnI', system: 'http://loinc.org' },
        provenance: { recordId: 'obs-tni-2', recordType: 'Observation', recordVersion: '1', sourceSystemId: 'lis' },
        relation: {
          supersededByFactId: null,
          supersedesFactId: tropFact.factId,
        },
      }),
    ])
    const tropBasedCard = makeCard({
      basedOnFactVersions: [{
        factId: tropFact.factId,
        itemCode: '89579-7',
        recordId: 'obs-tni-1',
        recordType: 'Observation',
        recordVersion: '1',
      }],
      cardId: 'trop-based-card',
    })
    const refreshedCards = markStalePromptCardsForLedger([...builtOpen.cards, tropBasedCard], amendedLedger)
    // 风险标签不单独成卡：标签挂在同包其余卡上，其依据事实被修订时该卡同样标为过期
    expect(builtOpen.cards.some(c => c.cardId.includes(':risk-tag:'))).toBe(false)
    const staleRiskCard = refreshedCards.find(c => c.cardId === 'trop-based-card')
    expect(staleRiskCard?.stale).toBe(true)
    expect(staleRiskCard?.staleReason).toBeTruthy()
  })

  it('computes historical knowledge replay diffs and hides retired claims', () => {
    const snapshots: KnowledgeSnapshot[] = [
      {
        claims: [
          {
            anchor: { locator: 'p1', page: 1, quoteFragment: 'q1', sha256: SHA_B, sourceId: 's1', title: 'G1', version: '2026' },
            applicabilityCondition: { category: 'diagnosis', itemCodes: ['I21.4'], kind: 'fact', presence: 'present', requireEligible: true },
            associatedConceptCodes: ['I21.4'],
            effectiveFrom: '2026-06-01T00:00:00Z',
            id: 'claim-legacy',
            packId: 'synthetic-pack-a',
            reviewerId: null,
            statementZh: '旧版常规提示条款',
            status: 'auto-verified',
            topicId: 't1',
            version: '1.0.0',
          },
        ],
        effectiveFrom: '2026-06-01T00:00:00Z',
        snapshotVersion: '2026.06.v1',
        topics: [{
          effectiveFrom: '2026-06-01T00:00:00Z',
          id: 't1',
          limitationsZh: ['仿真'],
          navigationZh: '导航',
          packId: 'synthetic-pack-a',
          references: [{ locator: 'p1', page: 1, quoteFragment: 'q1', sha256: SHA_B, sourceId: 's1', title: 'G1', version: '2026' }],
          reviewerId: null,
          status: 'auto-verified',
          titleZh: '专题',
          version: '1.0.0',
        }],
      },
      {
        claims: [
          {
            anchor: { locator: 'p1', page: 1, quoteFragment: 'q1', sha256: SHA_B, sourceId: 's1', title: 'G1', version: '2026' },
            applicabilityCondition: { category: 'diagnosis', itemCodes: ['I21.4'], kind: 'fact', presence: 'present', requireEligible: true },
            associatedConceptCodes: ['I21.4'],
            effectiveFrom: '2026-08-01T00:00:00Z',
            id: 'claim-legacy',
            packId: 'synthetic-pack-a',
            reviewerId: null,
            statementZh: '旧版常规提示条款',
            status: 'superseded',
            supersededByClaimId: 'claim-v2',
            topicId: 't1',
            version: '2.0.0',
          },
          {
            anchor: { locator: 'p2', page: 2, quoteFragment: 'q2', sha256: SHA_B, sourceId: 's1', title: 'G1', version: '2026' },
            applicabilityCondition: { category: 'diagnosis', itemCodes: ['I21.4'], kind: 'fact', presence: 'present', requireEligible: true },
            associatedConceptCodes: ['I21.4'],
            effectiveFrom: '2026-08-01T00:00:00Z',
            id: 'claim-v2',
            packId: 'synthetic-pack-a',
            reviewerId: 'rev-1',
            statementZh: '新版已审定指南推荐',
            status: 'published',
            topicId: 't1',
            version: '2.0.0',
          },
        ],
        effectiveFrom: '2026-08-01T00:00:00Z',
        snapshotVersion: '2026.08.v2',
        topics: [{
          effectiveFrom: '2026-08-01T00:00:00Z',
          id: 't1',
          limitationsZh: ['仿真'],
          navigationZh: '导航',
          packId: 'synthetic-pack-a',
          references: [{ locator: 'p1', page: 1, quoteFragment: 'q1', sha256: SHA_B, sourceId: 's1', title: 'G1', version: '2026' }],
          reviewerId: 'rev-1',
          status: 'published',
          titleZh: '专题',
          version: '2.0.0',
        }],
      },
    ]
    const ledger = makeLedger([makeFact()])
    const verifier = (a: { quoteFragment: string }) => ({ passageText: a.quoteFragment, valid: true })
    const evalV1 = evaluateKnowledgeSnapshotForPatient({
      asOf: '2026-06-15T00:00:00Z',
      ledger,
      packId: 'synthetic-pack-a',
      packVersion: '1.0.0',
      snapshots,
      verifySourcePassage: verifier,
    })
    const evalV2 = evaluateKnowledgeSnapshotForPatient({
      asOf: '2026-08-15T00:00:00Z',
      ledger,
      packId: 'synthetic-pack-a',
      packVersion: '1.0.0',
      snapshots,
      verifySourcePassage: verifier,
    })
    const baselineCards = [makeCard({
      cardId: 'encounter-open:claim:synthetic-pack-a:claim-legacy',
      knowledgeSnapshotVersion: '2026.06.v1',
      knowledgeStatus: 'auto-verified',
      source: { claimId: 'claim-legacy', label: 'G1' },
      summary: '旧版常规提示条款',
      trialBadgeZh: '试用版',
      trialDisclaimerZh: SIMULATION_TRIAL_DISCLAIMER_ZH,
    })]
    const latestCards = [makeCard({
      cardId: 'encounter-open:claim:synthetic-pack-a:claim-v2',
      knowledgeSnapshotVersion: '2026.08.v2',
      knowledgeStatus: 'published',
      source: { claimId: 'claim-v2', label: 'G1' },
      summary: '新版已审定指南推荐',
    })]
    const diff = computePromptCardKnowledgeDiff(
      baselineCards,
      latestCards,
      new Map([['synthetic-pack-a', compareKnowledgeEvaluations(evalV1, evalV2)]]),
    )
    expect(diff.cards.map(c => c.cardId)).toEqual(['encounter-open:claim:synthetic-pack-a:claim-v2'])
    expect(diff.cards[0]?.diffStatus).toBe('added')
    expect(diff.retiredHiddenClaimIds).toEqual(['claim-legacy'])
    expect(diff.diffs.find(d => d.claimId === 'claim-legacy')?.diffStatus).toBe('retired-hidden')
  })

  it('tracks dynamic rule-out missing checks, exit summary silencing, and point-scale skip-test guidance', () => {
    const pack = makeEffectivePack('synthetic-ruleout-pack', {
      exitCriteria: [
        {
          condition: {
            kind: 'allOf',
            nodes: [
              {
                abnormal: false,
                category: 'examination',
                itemCodes: ['11524-6'],
                kind: 'fact',
                minCount: 1,
                presence: 'present',
                requireEligible: true,
              },
              {
                abnormal: false,
                category: 'laboratory',
                itemCodes: ['89579-7'],
                kind: 'fact',
                minCount: 2,
                presence: 'present',
                requireEligible: true,
              },
            ],
          },
          descriptionZh: '完成心电图及至少 2 次连续正常高敏肌钙蛋白排查后自动退出',
          id: 'exit-normal-serial',
        },
      ],
      pointScales: [
        {
          criteria: [
            {
              condition: {
                category: 'laboratory',
                itemCodes: ['2160-0'],
                kind: 'fact',
                minValue: 133,
                presence: 'present',
                requireEligible: true,
              },
              id: 'high-cr',
              labelZh: '血清肌酐 >= 133 umol/L',
              points: 2,
            },
          ],
          guidelineCitation: {
            locator: '表 3 第 18 页',
            sourceTitle: '合成低危胸痛风险分层共识',
            version: '2026.1',
          },
          id: 'low-risk-ruleout-scale',
          riskBands: [
            {
              guidanceZh: '低危评分（0 分）可跳过非必要 D-二聚体检查并建议门急诊留观复评',
              labelZh: '低风险',
              maxScore: 0,
              minScore: 0,
              skipTests: true,
              skippableItemCodes: ['48065-7'],
            },
            {
              labelZh: '高风险',
              maxScore: null,
              minScore: 1,
            },
          ],
          titleZh: '合成胸痛低危筛查量表',
        },
      ],
      ruleOutChecklist: [
        {
          actionHintZh: '依次完成心电图与两次动态高敏肌钙蛋白 I',
          checkItems: [
            {
              condition: {
                category: 'examination',
                itemCodes: ['11524-6'],
                kind: 'fact',
                minCount: 1,
                presence: 'present',
                requireEligible: true,
              },
              id: 'check-ecg',
              labelZh: '12 导联心电图',
              purposeZh: '排查心梗',
            },
            {
              condition: {
                category: 'laboratory',
                itemCodes: ['89579-7'],
                kind: 'fact',
                minCount: 2,
                presence: 'present',
                requireEligible: true,
              },
              id: 'check-serial-tni',
              labelZh: '连续 ≥ 2 次高敏心肌肌钙蛋白 I',
              purposeZh: '排查心肌损伤',
            },
          ],
          id: 'high-risk-chest-pain-ruleout',
          requiredTestCodes: ['11524-6', '89579-7'],
          targetConditionCodes: ['I21.4', 'I26.9', 'I71.0'],
          titleZh: '急性上腹痛/胸痛三大高危病因排查清单',
          trigger: {
            category: 'diagnosis',
            itemCodes: ['R10.1'],
            kind: 'fact',
            presence: 'present',
            requireEligible: true,
          },
        },
      ],
      triggers: [
        {
          condition: {
            category: 'diagnosis',
            itemCodes: ['R10.1'],
            kind: 'fact',
            presence: 'present',
            requireEligible: true,
          },
          descriptionZh: 'R10.1 trigger',
          id: 'trigger-r10',
        },
      ],
    })

    const dxFact = makeFact({
      itemCode: { code: 'R10.1', display: '上腹痛', system: 'http://hl7.org/fhir/sid/icd-10' },
      value: { normalizedValue: 'R10.1', rawText: '上腹痛' },
    })
    const normalEcg = makeFact({
      abnormal: false,
      category: 'examination',
      factId: 'fact:local:DiagnosticReport:ecg-1:1',
      itemCode: { code: '11524-6', display: '12 导联心电图', system: 'http://loinc.org' },
      provenance: { recordId: 'ecg-1', recordType: 'DiagnosticReport', recordVersion: '1', sourceSystemId: 'ris' },
      value: { normalizedValue: 'normal', rawText: '窦性心律正常' },
    })
    const normalTni1 = makeFact({
      abnormal: false,
      category: 'laboratory',
      factId: 'fact:local:Observation:tni-1:1',
      itemCode: { code: '89579-7', display: '高敏心肌肌钙蛋白 I', system: 'http://loinc.org' },
      provenance: { recordId: 'tni-1', recordType: 'Observation', recordVersion: '1', sourceSystemId: 'lis' },
      value: { normalizedValue: { unit: 'ng/L', value: 4 }, rawText: '4 ng/L' },
    })
    const normalTni2 = makeFact({
      abnormal: false,
      category: 'laboratory',
      effectiveAt: '2026-08-24T11:00:00Z',
      factId: 'fact:local:Observation:tni-2:1',
      itemCode: { code: '89579-7', display: '高敏心肌肌钙蛋白 I', system: 'http://loinc.org' },
      provenance: { recordId: 'tni-2', recordType: 'Observation', recordVersion: '1', sourceSystemId: 'lis' },
      reportedAt: '2026-08-24T11:00:00Z',
      value: { normalizedValue: { unit: 'ng/L', value: 5 }, rawText: '5 ng/L' },
    })

    const activeEntry = {
      activationReason: 'trigger-matched' as const,
      activationStatus: 'active' as const,
      allowedTools: [],
      currentStageId: 'acute-stage',
      forbiddenActions: [],
      localizations: {},
      manualOverride: null,
      manualOverrideVersion: 0,
      matchedInapplicableIds: [],
      matchedInapplicables: [],
      matchedTriggers: [],
      matchedTriggerIds: ['trigger-r10'],
      packId: 'synthetic-ruleout-pack',
      packType: 'full' as const,
      readinessTasks: [],
      recognitionCard: null,
      specialty: 'synthetic',
      stages: [],
      status: 'active' as const,
      titleEn: 'Synthetic Ruleout Pack',
      titleZh: '合成高危排查包',
      version: '1.0.0',
    }

    // 1. Before ECG & troponin: both checks missing + point scale low-risk skip guidance emitted
    const builtInitial = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T09:00:00Z',
      evaluatedPacks: [{ effective: pack, entry: activeEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([dxFact]),
      timing: 'encounter-open',
    })
    const checklistInitial = builtInitial.cards.find(c => c.category === 'rule-out-checklist')
    expect(checklistInitial?.detail).not.toContain('I21.4')
    expect(checklistInitial?.detail).not.toContain('I26.9')
    expect(checklistInitial?.detail).not.toContain('I71.0')
    expect(checklistInitial?.detail).toContain('12 导联心电图')
    expect(checklistInitial?.detail).toContain('连续 ≥ 2 次高敏心肌肌钙蛋白 I')

    expect(checklistInitial?.ruleOutItems).toEqual([
      { basedOnFactVersions: [], id: 'check-ecg', itemCodes: ['11524-6'], labelZh: '12 导联心电图', purposeZh: '排查心梗', status: 'not-ordered' },
      { basedOnFactVersions: [], id: 'check-serial-tni', itemCodes: ['89579-7'], labelZh: '连续 ≥ 2 次高敏心肌肌钙蛋白 I', purposeZh: '排查心肌损伤', status: 'not-ordered' },
    ])

    const pointScaleCard = builtInitial.cards.find(c => c.cardId.includes('point-scale:'))
    expect(pointScaleCard?.category).toBe('recommendation')
    expect(pointScaleCard?.detail).toContain('合成低危胸痛风险分层共识')
    expect(pointScaleCard?.detail).toContain('表 3 第 18 页')
    expect(pointScaleCard?.detail).toContain('D-二聚体')
    expect(pointScaleCard?.detail).toContain('低危评分')
    const filteredInitial = filterPromptCardsBeforeDisplay({
      allergyCodes: new Set(),
      cards: builtInitial.cards,
      effectivePacks: [pack],
      ledger: makeLedger([dxFact]),
      renal: { status: 'creatinine-missing' },
    })
    expect(filteredInitial.visibleCards.some(c => c.cardId === pointScaleCard?.cardId)).toBe(true)

    // 2. After ECG + 1st troponin: ECG done, serial >=2 troponin still missing
    const builtOneTrop = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T10:00:00Z',
      evaluatedPacks: [{ effective: pack, entry: activeEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([dxFact, normalEcg, normalTni1]),
      timing: 'encounter-open',
    })
    const checklistOneTrop = builtOneTrop.cards.find(c => c.category === 'rule-out-checklist')
    expect(checklistOneTrop?.detail).not.toContain('尚缺检查/项目：12 导联心电图')
    expect(checklistOneTrop?.detail).toContain('连续 ≥ 2 次高敏心肌肌钙蛋白 I')
    const [ecgItem, tniItem] = checklistOneTrop!.ruleOutItems
    expect(ecgItem).toMatchObject({ id: 'check-ecg', resultText: '12 导联心电图：窦性心律正常', status: 'resulted' })
    expect(ecgItem?.basedOnFactVersions.map(ref => ref.recordId)).toEqual(['ecg-1'])
    expect(tniItem?.status).toBe('not-ordered')

    // 已开立但未出结果的申请（总账中的 ServiceRequest 事实）显示为已开立
    const orderedTni = makeFact({
      category: 'laboratory',
      eligibleForScoringAndRedLine: false,
      factId: 'fact:local:ServiceRequest:sr-tni-2:1',
      itemCode: { code: '89579-7', display: '高敏心肌肌钙蛋白 I', system: 'http://loinc.org' },
      provenance: { recordId: 'sr-tni-2', recordType: 'ServiceRequest', recordVersion: '1', sourceSystemId: 'clinmesh-his-fhir' },
      value: { normalizedValue: null, rawText: '已开立高敏心肌肌钙蛋白 I' },
      verificationStatus: 'provisional',
    })
    const builtOrdered = buildTimingPromptCards({
      asOf: '2026-08-24T10:30:00Z',
      evaluatedPacks: [{ effective: pack, entry: activeEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([dxFact, normalEcg, normalTni1, orderedTni]),
      subjectKind: 'outpatient',
      timing: 'encounter-open',
    })
    const orderedItems = builtOrdered.cards.find(c => c.category === 'rule-out-checklist')!.ruleOutItems
    expect(orderedItems.map(item => item.status)).toEqual(['resulted', 'ordered'])

    // 3. Exited pack emits ONE exit-summary card first, then is completely silent across subsequent timings
    const exitedLedger = makeLedger([dxFact, normalEcg, normalTni1, normalTni2])
    const exitedEntry = {
      ...activeEntry,
      activationReason: 'pack-exited' as const,
      activationStatus: 'inactive' as const,
      exited: true,
      exitReasonZh: '完成心电图及至少 2 次连续正常高敏肌钙蛋白排查后自动退出',
      matchedTriggerIds: [],
    }
    const builtExitedFirst = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T11:30:00Z',
      evaluatedPacks: [{ effective: pack, entry: exitedEntry, exitSummaryAlreadyEmitted: false, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: exitedLedger,
      timing: 'report-arrived',
    })
    expect(builtExitedFirst.cards).toHaveLength(1)
    expect(builtExitedFirst.cards[0]?.category).toBe('exit-summary')
    expect(builtExitedFirst.cards[0]?.detail).toContain('完成心电图及至少 2 次连续正常高敏肌钙蛋白排查后自动退出')
    // 摘要固定为短句，完整退出原因只在 detail，不截断
    expect(builtExitedFirst.cards[0]?.summary).toBe('专病包 synthetic-ruleout-pack已退出专病管理路径')

    const builtExitedLater = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T12:00:00Z',
      evaluatedPacks: [{ effective: pack, entry: exitedEntry, exitSummaryAlreadyEmitted: true, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: exitedLedger,
      timing: 'encounter-open',
    })
    expect(builtExitedLater.cards).toEqual([])
  })

  it('suppresses treatment cards from mutually-confusable packs and emits one merged differential card', () => {
    const packA = makeEffectivePack('confusable-pack-a', {
      confusablePacks: [{ differentialHintZh: '鉴别急性肺栓塞或大血管夹层', packId: 'confusable-pack-b' }],
      orderSets: [
        {
          id: 'order-set-a',
          items: [
            { channel: 'laboratory', key: 'lab-cr', kind: 'laboratory', panelServiceCodes: ['2160-0'], titleZh: '血清肌酐' },
          ],
          scopes: ['outpatient'],
          titleZh: '包 A 组套',
        },
      ],
      ruleOutChecklist: [
        {
          actionHintZh: '优先查心电图、hs-cTnI 与 D-二聚体',
          id: 'ruleout-a',
          requiredTestCodes: ['11524-6', '89579-7'],
          targetConditionCodes: ['I21.4'],
          titleZh: '包 A 排查',
          trigger: { category: 'diagnosis', itemCodes: ['R07.4'], kind: 'fact', presence: 'present', requireEligible: true },
        },
      ],
      triggers: [
        {
          condition: { category: 'diagnosis', itemCodes: ['R07.4'], kind: 'fact', presence: 'present', requireEligible: true },
          descriptionZh: 'Chest pain',
          id: 'trigger-a',
        },
      ],
    })
    const packB = makeEffectivePack('confusable-pack-b', {
      confusablePacks: [{ differentialHintZh: '鉴别非 ST 段抬高型心肌梗死', packId: 'confusable-pack-a' }],
      ruleOutChecklist: [
        {
          actionHintZh: '优先查 D-二聚体与 CTPA',
          id: 'ruleout-b',
          requiredTestCodes: ['48065-7'],
          targetConditionCodes: ['I26.9'],
          titleZh: '包 B 排查',
          trigger: { category: 'diagnosis', itemCodes: ['R07.4'], kind: 'fact', presence: 'present', requireEligible: true },
        },
      ],
      triggers: [
        {
          condition: { category: 'diagnosis', itemCodes: ['R07.4'], kind: 'fact', presence: 'present', requireEligible: true },
          descriptionZh: 'Chest pain',
          id: 'trigger-b',
        },
      ],
    })

    const ledger = makeLedger([
      makeFact({
        itemCode: { code: 'R07.4', display: '胸痛', system: 'http://hl7.org/fhir/sid/icd-10' },
        value: { normalizedValue: 'R07.4', rawText: '胸痛' },
      }),
    ])

    const makeActiveEntry = (id: string, titleZh: string, triggerId: string) => ({
      activationReason: 'trigger-matched' as const,
      activationStatus: 'active' as const,
      allowedTools: [],
      currentStageId: 'acute-stage',
      forbiddenActions: [],
      localizations: {},
      manualOverride: null,
      manualOverrideVersion: 0,
      matchedInapplicableIds: [],
      matchedInapplicables: [],
      matchedTriggers: [],
      matchedTriggerIds: [triggerId],
      packId: id,
      packType: 'full' as const,
      readinessTasks: [],
      recognitionCard: null,
      specialty: 'synthetic',
      stages: [],
      status: 'active' as const,
      titleEn: id,
      titleZh,
      version: '1.0.0',
    })

    const built = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T09:00:00Z',
      evaluatedPacks: [
        { effective: packA, entry: makeActiveEntry('confusable-pack-a', '专病包甲', 'trigger-a'), vocabulary: PUBLIC_CONCEPT_VOCABULARY },
        { effective: packB, entry: makeActiveEntry('confusable-pack-b', '专病包乙', 'trigger-b'), vocabulary: PUBLIC_CONCEPT_VOCABULARY },
      ],
      ledger,
      timing: 'encounter-open',
    })

    // No order-set / treatment recommendation / individual guideline claim cards from confusable packs
    expect(built.cards.some(c => c.category === 'order-set-risk' || c.category === 'quality-gate' || c.category === 'guideline-advice')).toBe(false)
    const differentialCards = built.cards.filter(c => c.cardId.includes(':confusable-differential:'))
    expect(differentialCards).toHaveLength(1)
    expect(differentialCards[0]?.category).toBe('rule-out-checklist')
    expect(differentialCards[0]?.detail).toContain('confusable-pack-a')
    expect(differentialCards[0]?.detail).toContain('confusable-pack-b')
    expect(differentialCards[0]?.detail).toContain('鉴别急性肺栓塞或大血管夹层')
    expect(differentialCards[0]?.detail).toContain('鉴别非 ST 段抬高型心肌梗死')

    const filtered = filterPromptCardsBeforeDisplay({
      allergyCodes: new Set(),
      cards: built.cards,
      effectivePacks: [packA, packB],
      ledger,
      renal: { status: 'creatinine-missing' },
    })
    expect(filtered.visibleCards.some(c => c.cardId === differentialCards[0]?.cardId)).toBe(true)
  })

  it('emits boundary prompt, preserves rule-out checklist and missing bedside items, and blocks treatments on inapplicable population', () => {
    const pack = makeEffectivePack('synthetic-inapplicable-pack', {
      ruleOutChecklist: [
        {
          actionHintZh: '妊娠期胸痛仍需核查心电图、高敏肌钙蛋白与主动脉夹层高危线索',
          id: 'preg-ruleout',
          requiredTestCodes: ['11524-6'],
          targetConditionCodes: ['I21.4', 'I26.9', 'I71.0'],
          titleZh: '胸痛高危病因排查',
          trigger: { category: 'diagnosis', itemCodes: ['R07.4'], kind: 'fact', presence: 'present', requireEligible: true },
        },
      ],
    })
    const ledger = makeLedger([
      makeFact({
        itemCode: { code: 'O99.8', display: '妊娠状态', system: 'http://hl7.org/fhir/sid/icd-10' },
        value: { normalizedValue: 'O99.8', rawText: '妊娠状态' },
      }),
      makeFact({
        factId: 'fact:local:Condition:cond-2:1',
        itemCode: { code: 'R07.4', display: '胸痛', system: 'http://hl7.org/fhir/sid/icd-10' },
        provenance: { recordId: 'cond-2', recordType: 'Condition', recordVersion: '1', sourceSystemId: 'local-his' },
        value: { normalizedValue: 'R07.4', rawText: '胸痛' },
      }),
    ])
    const inapplicableEntry = {
      activationReason: 'inapplicable-population' as const,
      activationStatus: 'inapplicable' as const,
      allowedTools: [],
      currentStageId: null,
      forbiddenActions: [],
      localizations: {},
      manualOverride: null,
      manualOverrideVersion: 0,
      matchedInapplicableIds: ['pregnancy-excluded'],
      matchedInapplicables: [],
      matchedTriggers: [],
      matchedTriggerIds: [],
      packId: 'synthetic-inapplicable-pack',
      packType: 'full' as const,
      readinessTasks: [],
      recognitionCard: null,
      specialty: 'synthetic',
      stages: [],
      status: 'active' as const,
      titleEn: 'Pack Inapplicable',
      titleZh: '合成包',
      version: '1.0.0',
    }

    const built = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T09:00:00Z',
      evaluatedPacks: [{ effective: pack, entry: inapplicableEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger,
      timing: 'encounter-open',
    })

    const boundaryCard = built.cards.find(c => c.category === 'inapplicable-population')
    expect(boundaryCard).toBeDefined()
    expect(boundaryCard?.summary).toContain('超出本包范围，请医生自行决策')
    expect(boundaryCard?.detail).toContain('妊娠合并症不适用本常规路径')

    expect(built.cards.some(c => c.category === 'rule-out-checklist')).toBe(true)
    // 床旁缺项只在住院提示，门诊不出缺项卡
    expect(built.cards.some(c => c.category === 'missing-fact')).toBe(false)
    const inpatientBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T09:00:00Z',
      evaluatedPacks: [{ effective: pack, entry: inapplicableEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger,
      subjectKind: 'inpatient',
      timing: 'encounter-open',
    })
    const missingCards = inpatientBuilt.cards.filter(c => c.category === 'missing-fact')
    expect(missingCards.length).toBeGreaterThan(0)
    const satisfiedCodes = missingCards.flatMap(c => c.suggestions.flatMap(s => s.itemCodes)).filter((code): code is string => code !== undefined)
    const satisfied = buildTimingPromptCards({
      asOf: '2026-08-24T09:00:00Z',
      evaluatedPacks: [{ effective: pack, entry: inapplicableEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger,
      satisfiedBedsideCodes: satisfiedCodes,
      subjectKind: 'inpatient',
      timing: 'encounter-open',
    })
    expect(satisfied.cards.some(c => c.category === 'missing-fact')).toBe(false)
    expect(built.cards.some(c => ['recommendation', 'order-set-risk', 'medication-safety', 'guideline-advice'].includes(c.category))).toBe(false)
  })

  it.each([
    ['active', 'encounter-open'],
    ['inactive', 'encounter-open'],
    ['inactive', 'report-arrived'],
  ] as const)('emits recognition prompt card for triggered %s pack at %s', (activationStatus, timing) => {
    const recPackRaw = validateAndParseDiseasePack({
      examSuite: { cases: [{ caseId: 'rec-1', expectedActive: true, titleZh: '识别测试' }], passThreshold: 0.8 },
      formulaRefs: [],
      inapplicablePopulations: [],
      manifest: {
        dependencies: [],
        formatVersion: 2,
        id: 'synthetic-recognition',
        operators: [],
        packType: 'recognition',
        platformVersionRange: '>=0.1.0',
        publisher: 'clinmesh-test',
        referenceDataDependencies: [],
        signingKeyId: null,
        specialty: 'synthetic',
        status: 'active',
        supportedTasks: ['early-triage-recognition'],
        terminologyDependencies: [],
        titleEn: 'Synthetic Recognition',
        titleZh: '合成识别专病包',
        version: '1.0.0',
      },
      recognitionCard: {
        differentialPackIds: ['synthetic-pack-a'],
        escalationGuidanceZh: '提示急诊科进一步检查排除高危病变',
        id: 'red-flag-card',
        summaryZh: '高危胸痛症状群识别卡',
        titleZh: '快速识别提示卡',
      },
      toolPolicy: { allowedTools: [], forbiddenActions: [] },
      triggers: [
        {
          condition: { category: 'diagnosis', itemCodes: ['R07.4'], kind: 'fact', presence: 'present', requireEligible: true },
          descriptionZh: 'Chest pain',
          id: 'rec-trigger',
        },
      ],
    })
    const recEffective: EffectiveDiseasePack = {
      contentHash: '1'.repeat(64),
      effectiveAllowedTools: [],
      effectiveExamPassThreshold: 0.8,
      effectiveForbiddenActions: [],
      effectiveRedLines: [],
      effectiveValidityDaysByItemCode: {},
      localizations: {},
      pack: recPackRaw,
      trustLevel: 'builtin',
    }
    const ledger = makeLedger([
      makeFact({
        itemCode: { code: 'R07.4', display: '胸痛', system: 'http://hl7.org/fhir/sid/icd-10' },
        value: { normalizedValue: 'R07.4', rawText: '胸痛' },
      }),
    ])
    const built = buildTimingPromptCards({
      subjectKind: 'outpatient',
      asOf: '2026-08-24T09:00:00Z',
      evaluatedPacks: [{
        effective: recEffective,
        entry: {
          activationReason: 'trigger-matched',
          activationStatus,
          ...(activationStatus === 'inactive' ? { bindingStatus: 'suggested' as const } : {}),
          allowedTools: [],
          currentStageId: null,
          forbiddenActions: [],
          localizations: {},
          manualOverride: null,
          manualOverrideVersion: 0,
          matchedInapplicableIds: [],
          matchedInapplicables: [],
          matchedTriggers: [],
          matchedTriggerIds: ['rec-trigger'],
          packId: 'synthetic-recognition',
          packType: 'recognition',
          readinessTasks: [],
          recognitionCard: recPackRaw.recognitionCard!,
          specialty: 'synthetic',
          stages: [],
          status: 'active',
          titleEn: 'Synthetic Recognition',
          titleZh: '合成识别专病包',
          version: '1.0.0',
        },
        vocabulary: PUBLIC_CONCEPT_VOCABULARY,
      }],
      ledger,
      timing,
    })

    const recCard = built.cards.find(c => c.category === 'recognition')
    expect(recCard).toMatchObject({ timing, blockingTier: 'none' })
    expect(recCard?.summary).toContain('快速识别提示卡')
    expect(recCard?.detail).toContain('提示急诊科进一步检查排除高危病变')
    const filtered = filterPromptCardsBeforeDisplay({
      allergyCodes: new Set(),
      cards: built.cards,
      effectivePacks: [recEffective],
      ledger,
      renal: { status: 'creatinine-missing' },
    })
    expect(filtered.visibleCards.some(c => c.category === 'recognition')).toBe(true)
  })

  it('merges phenotype candidate evidence and suggested workup into the same-pack recognition card', () => {
    const ref = (recordId: string) => ({ factId: `fact-${recordId}`, itemCode: '13457-7', recordId, recordType: 'Observation', recordVersion: '1' })
    const recognition = makeCard({
      basedOnFactVersions: [ref('ldl-1')],
      cardId: 'encounter-open:recognition:fh-pack:fh-clue',
      category: 'recognition',
      detail: '识别线索摘要；建议转诊评估',
      factSummaryZh: 'LDL-C 5.2 mmol/L（2026-08-24）',
      indicator: 'warning',
      knowledgeStatus: 'published',
      packId: 'fh-pack',
      summary: '家族性高胆固醇血症线索',
    })
    const phenotype = makeCard({
      basedOnFactVersions: [ref('ldl-1'), ref('ldl-2')],
      cardId: 'encounter-open:phenotype-candidate:fh',
      category: 'phenotype-candidate',
      detail: '跨时间表型识别发现疑似线索：2023 年 LDL-C 5.2。建议复核与确认检查：基因检测',
      factSummaryZh: 'LDL-C 5.2 mmol/L（2026-08-24）；早发心肌梗死家族史（2025-07-18）',
      knowledgeStatus: 'auto-verified',
      packId: 'fh-pack',
      suggestions: [{ actionKind: 'review-differential', id: 'review-phenotype-fh', isDraftOnly: true, itemCodes: ['GENE-FH'], labelZh: '复核表型线索及建议检查' }],
      trialBadgeZh: '试用版',
      trialDisclaimerZh: SIMULATION_TRIAL_DISCLAIMER_ZH,
    })
    const merged = mergePhenotypeIntoRecognitionCard(recognition, phenotype)
    expect(merged.cardId).toBe(recognition.cardId)
    expect(merged.category).toBe('recognition')
    expect(merged.detail).toContain('识别线索摘要')
    expect(merged.detail).toContain('基因检测')
    expect(merged.factSummaryZh).toBe('LDL-C 5.2 mmol/L（2026-08-24）；早发心肌梗死家族史（2025-07-18）')
    expect(merged.basedOnFactVersions.map(r => r.recordId)).toEqual(['ldl-1', 'ldl-2'])
    expect(merged.suggestions.map(s => s.id)).toEqual(['review-phenotype-fh'])
    expect(merged.trialBadgeZh).toBe('试用版')
  })

  it('populates factSummaryZh, ruleOut catalogItemId/unavailable reason, and clean order-set-risk attachTargets.templateId', () => {
    const fact = makeFact({
      effectiveAt: '2026-08-24T09:00:00+08:00',
      factId: 'fact-o99',
      itemCode: { code: 'O99.8', display: '妊娠状态', system: 'http://hl7.org/fhir/sid/icd-10' },
      provenance: {
        recordId: 'Condition/cond-o99',
        recordType: 'Condition',
        recordVersion: '1',
        sourceSystemId: 'his-1',
      },
      value: { normalizedValue: { code: 'O99.8', display: '妊娠状态', system: 'http://hl7.org/fhir/sid/icd-10' }, rawText: '妊娠状态' },
    })
    const ledger = makeLedger([fact])
    const pack = makeEffectivePack('synthetic-ui-gap-pack', {
      inapplicablePopulations: [{
        condition: { category: 'diagnosis', itemCodes: ['O99.8'], kind: 'fact', presence: 'present', requireEligible: true },
        descriptionZh: '妊娠合并症患者超出本包常规管理边界',
        id: 'preg-boundary',
      }],
      riskTags: [{
        candidateMedicationClasses: ['antiplatelet-aspirin'],
        condition: { category: 'diagnosis', itemCodes: ['O99.8'], kind: 'fact', presence: 'present', requireEligible: true },
        descriptionZh: '合并高风险情况，谨慎核对抗血小板用药',
        id: 'bleed-tag',
        labelZh: '高风险用药提示',
        severity: 'warning',
      }],
      ruleOutChecklist: [{
        actionHintZh: '排查关键指标',
        checkItems: [
          { id: 'item-ecg', labelZh: '心电图', purposeZh: '排查心肌缺血', requiredItemCodes: ['11524-6'] },
          { id: 'item-unmapped', labelZh: '院外特殊检查', purposeZh: '排查罕见病因', requiredItemCodes: ['UNMAPPED-999'] },
        ],
        id: 'gap-ruleout',
        requiredTestCodes: [],
        targetConditionCodes: ['I21.4'],
        titleZh: '重点病因排查',
        trigger: { category: 'diagnosis', itemCodes: ['O99.8'], kind: 'fact', presence: 'present', requireEligible: true },
      }],
    })
    const makeEntry = (
      targetPack: EffectiveDiseasePack,
      overrides: Partial<DiseasePackRuntimeEntry> = {},
    ): DiseasePackRuntimeEntry => ({
      activationReason: 'trigger-matched',
      activationStatus: 'active',
      allowedTools: [],
      currentStageId: null,
      forbiddenActions: [],
      localizations: {},
      manualOverride: null,
      manualOverrideVersion: 0,
      matchedInapplicableIds: [],
      matchedInapplicables: [],
      matchedTriggerIds: [],
      matchedTriggers: [],
      packId: targetPack.pack.manifest.id,
      packType: 'full',
      readinessTasks: [],
      recognitionCard: null,
      specialty: 'synthetic',
      stages: [],
      status: 'active',
      titleEn: 'Gap Test Pack',
      titleZh: '缺口测试包',
      version: '1.0.0',
      ...overrides,
    })
    const entry = makeEntry(pack, {
      activationStatus: 'inapplicable',
      matchedInapplicableIds: ['preg-boundary'],
      matchedInapplicables: [{
        basedOnFactVersions: [{ factId: 'fact-o99', itemCode: 'O99.8', recordId: 'Condition/cond-o99', recordType: 'Condition', recordVersion: '1' }],
        descriptionZh: '妊娠合并症患者超出本包常规管理边界',
        factSummaryZh: '妊娠状态（2026-08-24）',
        id: 'preg-boundary',
      }],
    })
    const lookup = (codes: readonly string[]) => codes.includes('11524-6')
      ? { catalogItemId: 'examination-ecg-12-lead', catalogItemKind: 'examination' as const }
      : { unavailableReasonZh: '本院当前目录暂无对应可开立检查/检验项，请医生手动检索目录或转诊处理' }

    const openBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T10:00:00+08:00',
      evaluatedPacks: [{ effective: pack, entry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger,
      resolveCatalogItemForCodes: lookup,
      subjectKind: 'outpatient',
      timing: 'encounter-open',
    })
    const inappCard = openBuilt.cards.find(c => c.category === 'inapplicable-population')
    expect(inappCard?.factSummaryZh).toBe('妊娠状态（2026-08-24）')
    const ruleOutCard = openBuilt.cards.find(c => c.category === 'rule-out-checklist')
    expect(ruleOutCard?.ruleOutItems).toEqual([
      expect.objectContaining({ catalogItemId: 'examination-ecg-12-lead', catalogItemKind: 'examination', id: 'item-ecg' }),
      expect.objectContaining({
        catalogItemId: null,
        catalogItemKind: null,
        catalogUnavailableReasonZh: '本院当前目录暂无对应可开立检查/检验项，请医生手动检索目录或转诊处理',
        id: 'item-unmapped',
      }),
    ])

    const activeEntry = makeEntry(pack, { activationStatus: 'active' })
    const orderDraftBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T10:00:00+08:00',
      candidateMedicationClasses: ['antiplatelet-aspirin'],
      evaluatedPacks: [{ effective: pack, entry: activeEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger,
      selectedTemplateId: 'tpl-secret-internal-id',
      subjectKind: 'outpatient',
      timing: 'order-draft-select',
    })
    const riskCard = orderDraftBuilt.cards.find(c => c.category === 'order-set-risk')
    expect(riskCard?.detail).toBe('合并高风险情况，谨慎核对抗血小板用药')
    expect(riskCard?.detail).not.toContain('tpl-secret-internal-id')
    expect(riskCard?.attachTargets?.templateId).toBe('tpl-secret-internal-id')
  })

  it('maps INVESTIGATION_WITHOUT_INDICATION alert to indication-alert card carrying structured basis and ruleId', () => {
    const ledger = makeLedger([])
    const built = buildTimingPromptCards({
      asOf: '2026-08-24T09:00:00+08:00',
      evaluatedPacks: [],
      ledger,
      qualityCheck: {
        alerts: [{
          basis: {
            foundZh: '心电图未见缺血改变；肌钙蛋白正常',
            judgementZh: '低危胸壁痛，暂不建议常规行冠状动脉 CTA',
            needZh: '需具备冠心病/ACS 诊断或心肌缺血客观依据',
          },
          catalogItemId: 'hospital-service-coronary-cta',
          code: 'INVESTIGATION_WITHOUT_INDICATION',
          evidence: [],
          message: '冠状动脉 CTA 缺少检查适应证',
          ruleId: 'coronary-cta-indication',
          tier: 'alert',
        }],
        evaluatedAt: '2026-08-24T09:00:00+08:00',
        gate: 'outpatient-prescription',
        packId: 'coronary-cad',
        packVersion: '1.0.0',
        redLines: [],
        status: 'alert',
      },
      subjectKind: 'outpatient',
      timing: 'order-sign',
    })
    const card = built.cards.find(c => c.cardId === 'order-sign:quality:INVESTIGATION_WITHOUT_INDICATION:hospital-service-coronary-cta')
    expect(card?.category).toBe('indication-alert')
    expect(card?.blockingTier).toBe('alert')
    expect(card?.indicationBasis).toEqual({
      foundZh: '心电图未见缺血改变；肌钙蛋白正常',
      judgementZh: '低危胸壁痛，暂不建议常规行冠状动脉 CTA',
      needZh: '需具备冠心病/ACS 诊断或心肌缺血客观依据',
    })
    expect(card?.ruleId).toBe('coronary-cta-indication')
  })

  it('preserves full factId/recordId beyond 128 chars, marks active ServiceRequest items ordered without satisfying resulted/readiness, and enriches recognition suggestions', () => {
    const longRecordId = `ext-rec-${'a'.repeat(145)}`
    const longFactId = `fact:clinmesh-visible-source-history:Observation:${longRecordId}:1`
    const externalFact = makeFact({
      category: 'laboratory',
      clinicianVerification: {
        note: null,
        verified: false,
        verifiedAt: null,
        verifiedByActorId: null,
        verifiedByPractitionerId: null,
      },
      factId: longFactId,
      institutionScope: 'external',
      itemCode: { code: '2000404A', display: '低密度脂蛋白胆固醇', system: 'urn:wst' },
      provenance: {
        recordId: longRecordId,
        recordType: 'Observation',
        recordVersion: '1',
        sourceSystemId: 'clinmesh-visible-source-history',
      },
      verificationStatus: 'provisional',
    })
    const orderedDdimerSr = makeFact({
      category: 'laboratory',
      factId: 'fact:clinmesh-his-fhir:ServiceRequest:sr-ddimer-1:1',
      itemCode: { code: '48065-7', display: 'D-二聚体', system: 'http://loinc.org' },
      provenance: {
        recordId: 'sr-ddimer-1',
        recordType: 'ServiceRequest',
        recordVersion: '1',
        sourceSystemId: 'clinmesh-his-fhir',
      },
      recordStatus: 'final',
      value: { normalizedValue: null, rawText: '已开立待执行' },
    })
    const orderedCreatinineSr = makeFact({
      category: 'laboratory',
      factId: 'fact:clinmesh-his-fhir:ServiceRequest:sr-creatinine-1:1',
      itemCode: { code: '2160-0', display: '血清肌酐', system: 'http://loinc.org' },
      provenance: {
        recordId: 'sr-creatinine-1',
        recordType: 'ServiceRequest',
        recordVersion: '1',
        sourceSystemId: 'clinmesh-his-fhir',
      },
      recordStatus: 'final',
      value: { normalizedValue: null, rawText: '已开立待执行' },
    })
    const diagFact = makeFact({
      category: 'diagnosis',
      itemCode: { code: 'I21.4', display: '急性心肌梗死', system: 'http://hl7.org/fhir/sid/icd-10' },
    })

    const ledger = makeLedger([diagFact, externalFact, orderedDdimerSr, orderedCreatinineSr])
    const pack = makeEffectivePack('ruleout-order-pack', {
      readinessTasks: [
        {
          criticalItems: [
            {
              category: 'laboratory',
              itemCode: '2160-0',
              labelZh: '血清肌酐',
              maxAgeDays: 14,
            },
          ],
          secondaryItems: [],
          taskId: 'pci-preop-guideline-advice',
          titleZh: 'PCI 术前评估',
        },
      ],
      ruleOutChecklist: [
        {
          actionHintZh: '排查肺栓塞高危指标',
          checkItems: [
            {
              condition: {
                abnormal: false,
                category: 'laboratory',
                itemCodes: ['48065-7', '0501703A'],
                kind: 'fact',
                presence: 'present',
                requireEligible: true,
              },
              id: 'd-dimer',
              labelZh: 'D-二聚体',
              minCount: 1,
              purposeZh: '排查肺栓塞',
              requiredItemCodes: ['48065-7', '0501703A'],
            },
          ],
          id: 'chest-pain-differential',
          targetConditionCodes: ['I26.9'],
          titleZh: '胸痛高危排查',
          trigger: { category: 'diagnosis', itemCodes: ['I21.4'], kind: 'fact', presence: 'present', requireEligible: true },
        },
      ],
    })
    const makeRuntimeEntryForTest = (
      effective: EffectiveDiseasePack,
      overrides: Partial<DiseasePackRuntimeEntry> = {},
    ): DiseasePackRuntimeEntry => ({
      activationReason: overrides.matchedInapplicableIds?.length ? 'inapplicable-population' : 'trigger-matched',
      activationStatus: 'active',
      allowedTools: [],
      currentStageId: null,
      forbiddenActions: [],
      localizations: {},
      manualOverride: null,
      manualOverrideVersion: 0,
      matchedInapplicableIds: [],
      matchedInapplicables: [],
      matchedTriggerIds: [],
      matchedTriggers: [],
      packId: effective.pack.manifest.id,
      packType: effective.pack.manifest.packType,
      readinessTasks: [],
      recognitionCard: effective.pack.recognitionCard ?? null,
      specialty: effective.pack.manifest.specialty,
      stages: [],
      status: effective.pack.manifest.status,
      titleEn: effective.pack.manifest.titleEn,
      titleZh: effective.pack.manifest.titleZh,
      version: effective.pack.manifest.version,
      ...overrides,
    })
    const entry = makeRuntimeEntryForTest(pack, { activationStatus: 'active' })
    const built = buildTimingPromptCards({
      asOf: '2026-08-24T10:00:00Z',
      evaluatedPacks: [{ effective: pack, entry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger,
      resolveCatalogItemForCodes: codes => codes.includes('48065-7')
        ? {
            allowedIndicationCodes: ['chest-pain'],
            catalogItemId: 'lab-ddimer',
            catalogItemKind: 'laboratory',
            reviewedService: {
              id: 'lab-ddimer',
              outpatientBilling: {
                currency: 'CNY',
                effectiveOn: '2026-08-24',
                id: 'outpatient-charge-definition-lab-ddimer',
                priceFen: 5500,
                source: 'published-synthetic-laboratory-price',
                unit: '项目',
                version: 1,
              },
              version: 1,
            },
          }
        : undefined,
      subjectKind: 'outpatient',
      timing: 'encounter-open',
    })

    const localReported = makeFact({
      factId: 'reported-local-family', institutionScope: 'local', eligibleForScoringAndRedLine: false,
      qualityFlags: ['reported-unverified'],
      provenance: { recordId: 'Previsit/round-1', recordType: 'ClinicalReportedFact', recordVersion: '1', sourceSystemId: 'clinmesh-previsit-intake' },
      value: { rawText: '家属记得肌酐升高', normalizedValue: null, respondent: 'family' },
    })
    const reportBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T10:00:00Z',
      evaluatedPacks: [{ effective: pack, entry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([...ledger.facts, localReported]),
      subjectKind: 'outpatient',
      timing: 'report-arrived',
    })
    const externalCard = reportBuilt.cards.find(
      c => c.category === 'missing-fact' && c.basedOnFactVersions.some(ref => ref.factId === longFactId),
    )
    expect(externalCard?.basedOnFactVersions[0]?.factId).toBe(longFactId)
    expect(externalCard?.basedOnFactVersions[0]?.recordId).toBe(longRecordId)
    expect(externalCard?.factSummaryZh).toContain('2026-')
    const reportedCard = reportBuilt.cards.find(card => card.basedOnFactVersions.some(ref => ref.factId === 'reported-local-family'))
    expect(reportedCard?.summary).toContain('家属代述')
    expect(reportedCard?.factSummaryZh).toContain('家属代述')
    expect(reportedCard?.factSummaryZh).toContain('家属记得肌酐升高')
    expect(reportedCard?.suggestions[0]?.actionKind).toBe('verify-reported-fact')

    // Suggested (unconfirmed) packs still emit non-blocking report-arrived missing-fact cards for unverified external facts
    const suggestedReportBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T10:00:00Z',
      evaluatedPacks: [{
        effective: pack,
        entry: { ...entry, activationStatus: 'inactive', bindingSource: 'trigger-suggestion', bindingStatus: 'suggested' },
        vocabulary: PUBLIC_CONCEPT_VOCABULARY,
      }],
      ledger: makeLedger([...ledger.facts, localReported]),
      subjectKind: 'outpatient',
      timing: 'report-arrived',
    })
    expect(suggestedReportBuilt.cards.some(
      c => c.category === 'missing-fact' && c.basedOnFactVersions.some(ref => ref.factId === longFactId),
    )).toBe(true)
    expect(suggestedReportBuilt.cards.some(c => c.category === 'indication-alert')).toBe(false)

    const ruleOutCard = built.cards.find(c => c.category === 'rule-out-checklist')
    expect(ruleOutCard?.ruleOutItems[0]?.status).toBe('ordered')
    expect(ruleOutCard?.ruleOutItems[0]?.allowedIndicationCodes).toEqual(['chest-pain'])
    expect(ruleOutCard?.ruleOutItems[0]?.reviewedService?.id).toBe('lab-ddimer')

    const readiness = evaluateTaskReadiness(pack, 'pci-preop-guideline-advice', ledger, {
      asOf: '2026-08-24T10:00:00Z',
      vocabulary: PUBLIC_CONCEPT_VOCABULARY,
    })
    expect(readiness.canProceed).toBe(false)
    expect(readiness.status).toBe('missing-critical')
    expect(readiness.missingCriticalItems.map(i => i.itemCode)).toContain('2160-0')

    const recPackRaw = validateAndParseDiseasePack({
      examSuite: { cases: [{ caseId: 'c2', expectedActive: true, titleZh: '识别卡测试' }], passThreshold: 0.8 },
      inapplicablePopulations: [],
      knowledgeSnapshots: [],
      manifest: {
        dependencies: [],
        formatVersion: 2,
        id: 'recognition-sample',
        operators: [],
        packType: 'recognition',
        platformVersionRange: '>=0.1.0',
        publisher: 'clinmesh-test',
        referenceDataDependencies: [],
        signingKeyId: null,
        specialty: 'cardiology',
        status: 'active',
        supportedTasks: ['early-phenotype-recognition'],
        terminologyDependencies: [],
        titleEn: 'FH Recognition',
        titleZh: '家族性高胆固醇血症识别',
        version: '1.0.0',
      },
      recognitionCard: {
        differentialPackIds: [],
        diseaseNameZh: '家族性高胆固醇血症（FH）',
        escalationGuidanceZh: '完善 TSH 及基因检测',
        id: 'fh-recognition',
        suggestedWorkupItems: [
          { id: 'workup-tsh', itemCodes: ['1200604A'], labelZh: '促甲状腺激素测定' },
          { id: 'workup-gene', itemCodes: ['LDLR-APOB-PCSK9-panel'], labelZh: 'FH 致病基因检测' },
        ],
        summaryZh: '发现高 LDL-C 线索',
        titleZh: '疑似家族性高胆固醇血症',
      },
      toolPolicy: { allowedTools: [], forbiddenActions: [] },
      triggers: [{ condition: { category: 'diagnosis', itemCodes: ['I21.4'], kind: 'fact', presence: 'present', requireEligible: true }, descriptionZh: '触发', id: 'tr-1' }],
    })
    const recEffective: EffectiveDiseasePack = {
      contentHash: '1'.repeat(64),
      effectiveAllowedTools: [],
      effectiveExamPassThreshold: 0.8,
      effectiveForbiddenActions: [],
      effectiveRedLines: [],
      effectiveValidityDaysByItemCode: {},
      localizations: {},
      pack: recPackRaw,
      trustLevel: 'builtin',
    }
    const recEntry = makeRuntimeEntryForTest(recEffective, {
      activationStatus: 'active',
      matchedTriggers: [{
        basedOnFactVersions: [{ factId: longFactId, itemCode: '2000404A', recordId: longRecordId, recordType: 'Observation', recordVersion: '1' }],
        descriptionZh: '触发',
        factSummaryZh: 'LDL-C 升高',
        id: 'tr-1',
      }],
    })
    const recBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T10:00:00Z',
      evaluatedPacks: [{ effective: recEffective, entry: recEntry, vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([diagFact]),
      resolveCatalogItemForCodes: codes => codes.includes('1200604A')
        ? {
            allowedIndicationCodes: ['screening'],
            catalogItemId: 'lab-tsh',
            catalogItemKind: 'laboratory',
            reviewedService: { id: 'lab-tsh', outpatientBilling: null, version: 2 },
          }
        : { unavailableReasonZh: '本院目录暂未开展' },
      subjectKind: 'outpatient',
      timing: 'encounter-open',
    })
    const recCard = recBuilt.cards.find(c => c.category === 'recognition')!
    expect(recCard.diseaseNameZh).toBe('家族性高胆固醇血症（FH）')
    expect(recCard.suggestions).toHaveLength(2)
    expect(recCard.suggestions[0]?.catalogItemId).toBe('lab-tsh')
    expect(recCard.suggestions[0]?.reviewedService?.version).toBe(2)
    expect(recCard.suggestions[1]?.catalogUnavailableReasonZh).toBe('本院目录暂未开展')

    const phenotypeCard: ClinicalPromptCard = {
      ...recCard,
      cardId: 'encounter-open:phenotype-candidate:familial-hypercholesterolemia',
      category: 'phenotype-candidate',
      suggestions: [
        recCard.suggestions[0]!,
        { actionKind: 'review-differential', id: 'review-phenotype-fh', isDraftOnly: true, labelZh: '复核 FH' },
      ],
    }
    const merged = mergePhenotypeIntoRecognitionCard(recCard, phenotypeCard)
    expect(merged.diseaseNameZh).toBe('家族性高胆固醇血症（FH）')
    expect(merged.suggestions.map(s => s.id)).toEqual(['workup-tsh', 'workup-gene', 'review-phenotype-fh'])
  })

  it('populates ruleOut noteZh (including conditional pregnancy notes) and latestResult on partial troponin results', () => {
    const chestPainDx = makeFact({
      category: 'diagnosis',
      itemCode: { code: 'R07.4', display: '胸痛', system: 'http://hl7.org/fhir/sid/icd-10' },
      provenance: { recordId: 'cond-r07', recordType: 'Condition', recordVersion: '1', sourceSystemId: 'his-1' },
      value: { normalizedValue: 'R07.4', rawText: '胸痛' },
    })
    const pregDx = makeFact({
      category: 'diagnosis',
      factId: 'fact-preg-z33',
      itemCode: { code: 'Z33', display: '妊娠状态', system: 'http://hl7.org/fhir/sid/icd-10' },
      provenance: { recordId: 'cond-z33', recordType: 'Condition', recordVersion: '1', sourceSystemId: 'his-1' },
      value: { normalizedValue: 'Z33', rawText: '妊娠状态' },
    })
    const firstHsTni = makeFact({
      abnormal: false,
      category: 'laboratory',
      effectiveAt: '2026-08-24T10:52:00+08:00',
      factId: 'fact-hs-tni-1',
      itemCode: { code: '89579-7', display: '高敏肌钙蛋白 I', system: 'http://loinc.org' },
      provenance: { recordId: 'obs-hs-tni-1', recordType: 'Observation', recordVersion: '1', sourceSystemId: 'his-1' },
      value: { normalizedValue: { value: 7, unit: 'ng/L' }, rawText: '7 ng/L' },
    })

    const ruleOutPack = makeEffectivePack('ruleout-notes-pack', {
      ruleOutChecklist: [
        {
          actionHintZh: '排查心肌损伤与肺栓塞',
          checkItems: [
            {
              condition: {
                abnormal: false,
                category: 'laboratory',
                itemCodes: ['89579-7', '2100404B'],
                kind: 'fact',
                minCount: 2,
                presence: 'present',
                requireEligible: true,
              },
              id: 'serial-hs-ctni',
              labelZh: '动态高敏心肌肌钙蛋白 I',
              minCount: 2,
              noteZh: '需 2 次正常；未核对两次采血间隔与胸痛发作时间，请结合临床判断',
              purposeZh: '排查心肌损伤',
              requireNormal: true,
              requiredItemCodes: ['89579-7', '2100404B'],
            },
            {
              condition: {
                abnormal: false,
                category: 'laboratory',
                itemCodes: ['48065-7', '0501703A'],
                kind: 'fact',
                presence: 'present',
                requireEligible: true,
              },
              conditionalNotes: [
                {
                  condition: {
                    category: 'diagnosis',
                    itemCodePattern: '^(?:Z33|Z34|O0[0-9]|O[1-9][0-9])',
                    kind: 'fact',
                    presence: 'present',
                    requireEligible: true,
                  },
                  noteZh: '孕期 D-二聚体生理性升高，结果解读请结合孕周',
                },
              ],
              id: 'd-dimer',
              labelZh: 'D-二聚体',
              minCount: 1,
              purposeZh: '排查肺栓塞',
              requireNormal: true,
              requiredItemCodes: ['48065-7', '0501703A'],
            },
          ],
          id: 'chest-pain-diff',
          targetConditionCodes: ['I21.4', 'I26.9'],
          titleZh: '胸痛高危排查',
          trigger: { category: 'diagnosis', itemCodes: ['R07.4'], kind: 'fact', presence: 'present', requireEligible: true },
        },
      ],
    })
    const makeLocalEntry = (effective: EffectiveDiseasePack): DiseasePackRuntimeEntry => ({
      activationReason: 'trigger-matched',
      activationStatus: 'active',
      allowedTools: [],
      currentStageId: null,
      forbiddenActions: [],
      localizations: {},
      manualOverride: null,
      manualOverrideVersion: 0,
      matchedInapplicableIds: [],
      matchedInapplicables: [],
      matchedTriggerIds: [],
      matchedTriggers: [],
      packId: effective.pack.manifest.id,
      packType: effective.pack.manifest.packType,
      readinessTasks: [],
      recognitionCard: null,
      specialty: effective.pack.manifest.specialty,
      stages: [],
      status: effective.pack.manifest.status,
      titleEn: effective.pack.manifest.titleEn,
      titleZh: effective.pack.manifest.titleZh,
      version: effective.pack.manifest.version,
    })

    const nonPregBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T11:00:00+08:00',
      evaluatedPacks: [{ effective: ruleOutPack, entry: makeLocalEntry(ruleOutPack), vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([chestPainDx, firstHsTni]),
      subjectKind: 'outpatient',
      timing: 'encounter-open',
    })
    const nonPregCard = nonPregBuilt.cards.find(c => c.category === 'rule-out-checklist')!
    const troponinItem = nonPregCard.ruleOutItems.find(i => i.id === 'serial-hs-ctni')!
    const ddimerNonPreg = nonPregCard.ruleOutItems.find(i => i.id === 'd-dimer')!
    expect(troponinItem.status).toBe('not-ordered')
    expect(troponinItem.noteZh).toBe('需 2 次正常；未核对两次采血间隔与胸痛发作时间，请结合临床判断')
    expect(troponinItem.latestResult).toEqual({
      abnormal: false,
      count: 1,
      factId: 'fact-hs-tni-1',
      observedAt: '2026-08-24T10:52:00+08:00',
      requiredCount: 2,
      summaryZh: '第 1 次 7 ng/L 正常',
      valueText: '7 ng/L',
    })
    expect(ddimerNonPreg.noteZh).toBeUndefined()
    expect(ddimerNonPreg.latestResult).toBeUndefined()

    const pregBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T11:00:00+08:00',
      evaluatedPacks: [{ effective: ruleOutPack, entry: makeLocalEntry(ruleOutPack), vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([chestPainDx, pregDx, firstHsTni]),
      subjectKind: 'outpatient',
      timing: 'encounter-open',
    })
    const pregCard = pregBuilt.cards.find(c => c.category === 'rule-out-checklist')!
    expect(pregCard.ruleOutItems.find(i => i.id === 'd-dimer')?.noteZh).toBe('孕期 D-二聚体生理性升高，结果解读请结合孕周')
    expect(pregCard.detail).not.toContain('I21.4')
    expect(pregCard.detail).not.toContain('重点排查诊断编码')

    // Point scale without skipTests/skippableItemCodes must NOT infer low-risk skip from Chinese text keywords
    const textOnlyScalePack = validateAndParseDiseasePack({
      ...ruleOutPack.pack,
      pointScales: [
        {
          criteria: [
            {
              condition: { category: 'laboratory', itemCodes: ['2160-0'], kind: 'fact', minValue: 133, presence: 'present', requireEligible: true },
              id: 'high-cr',
              labelZh: '血肌酐 >= 133',
              points: 2,
            },
          ],
          guidelineCitation: { locator: '表 1', sourceTitle: '结构化测试共识', version: '2026.1' },
          id: 'structured-skip-scale',
          riskBands: [
            { guidanceZh: '无需或免于检查文本字样但未声明 skipTests', labelZh: '低危对照组', maxScore: 0, minScore: 0 },
            { labelZh: '高风险', maxScore: null, minScore: 1 },
          ],
          titleZh: '结构化免检对照组',
        },
        {
          criteria: [
            {
              condition: { category: 'laboratory', itemCodes: ['2160-0'], kind: 'fact', minValue: 133, presence: 'present', requireEligible: true },
              id: 'high-cr-2',
              labelZh: '血肌酐 >= 133',
              points: 2,
            },
          ],
          guidelineCitation: { locator: '表 2', sourceTitle: '结构化测试共识', version: '2026.1' },
          id: 'structured-codes-scale',
          riskBands: [
            { guidanceZh: '仅限特定项目免检', labelZh: '零分档', maxScore: 0, minScore: 0, skippableItemCodes: ['48065-7'] },
          ],
          titleZh: '结构化项目编码免检量表',
        },
      ],
    })
    const textOnlyEffective: EffectiveDiseasePack = { ...ruleOutPack, pack: textOnlyScalePack }
    const scaleCardsBuilt = buildTimingPromptCards({
      asOf: '2026-08-24T11:00:00+08:00',
      evaluatedPacks: [{ effective: textOnlyEffective, entry: makeLocalEntry(textOnlyEffective), vocabulary: PUBLIC_CONCEPT_VOCABULARY }],
      ledger: makeLedger([chestPainDx]),
      subjectKind: 'outpatient',
      timing: 'encounter-open',
    })
    const nonSkipCard = scaleCardsBuilt.cards.find(c => c.cardId.endsWith(':structured-skip-scale'))!
    const structuredSkipCard = scaleCardsBuilt.cards.find(c => c.cardId.endsWith(':structured-codes-scale'))!
    expect(nonSkipCard.indicator).toBe('warning')
    expect(nonSkipCard.summary).not.toContain('低危可免检')
    expect(nonSkipCard.skippableItemCodes).toBeUndefined()
    expect(structuredSkipCard.indicator).toBe('info')
    expect(structuredSkipCard.summary).toContain('低危可免检')
    expect(structuredSkipCard.skippableItemCodes).toEqual(['48065-7'])
  })
})
