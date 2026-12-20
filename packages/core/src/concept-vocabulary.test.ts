import type { ClinicalFact, ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'
import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import { describe, expect, it } from 'vitest'
import { evaluateClinicalFactLedger } from './clinical-fact-ledger.ts'
import {
  ConceptVocabularyError,
  PUBLIC_CONCEPT_VOCABULARY,
  evaluateConceptMappingEligibility,
  expandSearchQueryWithApprovedSynonyms,
  getConceptAncestors,
  getConceptDescendants,
  mergeThreeLayerConceptVocabulary,
  resolveEffectiveConceptVocabulary,
  resolveLedgerFactsForConcept,
  resolvePharmacologyClassesFromVocabulary,
  validateAndNormalizeVocabularyOverride,
} from './concept-vocabulary.ts'
import { evaluatePackTrigger, validateAndParseDiseasePack } from './disease-pack.ts'

function makeFact(overrides: Partial<ClinicalFact> & Pick<ClinicalFact, 'factId' | 'category' | 'itemCode' | 'value'>): ClinicalFact {
  return {
    clinicianVerification: {
      note: null,
      verified: false,
      verifiedAt: null,
      verifiedByActorId: null,
      verifiedByPractitionerId: null,
    },
    conflictingFactIds: [],
    effectiveAt: '2026-08-24T09:00:00+08:00',
    eligibleForScoringAndRedLine: true,
    ineligibleReasons: [],
    ingestedAt: '2026-08-24T09:05:00+08:00',
    institutionScope: 'local',
    isExpiredAtAsOf: false,
    mappingVersion: '2026-11-24.r1',
    method: null,
    orderedAt: '2026-08-24T08:40:00+08:00',
    presence: 'present',
    provenance: {
      recordId: overrides.factId,
      recordType: 'Observation',
      recordVersion: '1',
      sourceSystemId: 'clinmesh-his-fhir',
    },
    qualityFlags: [],
    recordStatus: 'final',
    relation: { supersededByFactId: null, supersedesFactId: null },
    reportedAt: '2026-08-24T09:10:00+08:00',
    requiresRecheckPrompt: false,
    specimenOrSite: null,
    suspiciousReasons: [],
    validityDays: 30,
    verificationStatus: 'confirmed',
    ...overrides,
  }
}

function makeLedger(facts: ClinicalFact[], asOf = '2026-08-24T12:00:00+08:00'): ClinicalFactLedger {
  return {
    facts,
    includeSuperseded: false,
    patientId: 'patient-vocab-1',
    subjectId: 'case-vocab-1',
    subjectKind: 'outpatient',
    summary: {
      conflictCount: 0,
      eligibleCount: facts.filter(f => f.eligibleForScoringAndRedLine).length,
      expiredCount: 0,
      externalUnverifiedCount: 0,
      notAskedCount: 0,
      unknownCount: 0,
      supersededCount: 0,
      suspiciousCount: 0,
      totalFacts: facts.length,
      verifiedExternalCount: 0,
    },
    trace: {
      evaluatedAsOf: asOf,
      hospitalId: 'hospital-synthetic-clinmesh',
      mappingVersion: '2026-11-24.r1',
    },
  }
}

describe('concept-vocabulary core engine', () => {
  it.each(['not-asked', 'unknown'] as const)('%s 不参与概念规则或红线输入解析', presence => {
    const ledger = makeLedger([makeFact({ factId: 'unknown-creat', category: 'laboratory', itemCode: { code: '2160-0', system: 'http://loinc.org', display: '肌酐' }, presence, value: { rawText: '答不清', normalizedValue: null } })])
    for (const mode of ['hint', 'scoring-or-redline'] as const) {
      expect(resolveLedgerFactsForConcept({ ledger, mode, targetConceptCode: '2160-0', vocabulary: PUBLIC_CONCEPT_VOCABULARY }).facts).toEqual([])
    }
  })
  it('provides public 3-layer hierarchy, pharmacology classes, ancestors & descendants', () => {
    expect(getConceptAncestors('nstemi', PUBLIC_CONCEPT_VOCABULARY)).toEqual([
      'myocardial-infarction',
      'acute-coronary-syndrome',
      'coronary-artery-disease',
    ])
    expect(getConceptDescendants('antiplatelet', PUBLIC_CONCEPT_VOCABULARY)).toEqual([
      'antiplatelet-aspirin',
      'p2y12',
    ])
    expect(resolvePharmacologyClassesFromVocabulary(['penicillin'])).toEqual([
      'penicillin',
      'antibacterial',
      'pharmacology-class',
    ])
    expect(resolvePharmacologyClassesFromVocabulary(['calcium-channel-blocker'])).toEqual([
      'ccb',
      'antihypertensive',
      'cardiovascular-therapy',
      'pharmacology-class',
    ])
    expect(resolvePharmacologyClassesFromVocabulary(['antiplatelet-aspirin', 'statin'])).toEqual(
      expect.arrayContaining(['antiplatelet-aspirin', 'antiplatelet', 'statin', 'lipid-lowering', 'pharmacology-class']),
    )
    for (const extraClass of ['fluid', 'antiviral', 'analgesic']) {
      expect(resolvePharmacologyClassesFromVocabulary([extraClass])).toEqual(
        expect.arrayContaining([extraClass, 'pharmacology-class']),
      )
    }
  })

  it('merges 3 layers cleanly and enforces hospital leaf-only, non-overwrite, cycle & target checks', () => {
    const packLayer: ConceptVocabulary = {
      mappings: [
        {
          effectiveDate: '2026-06-01',
          id: 'pack-map-exact',
          relation: 'exact',
          reviewStatus: 'approved',
          reviewerId: 'rev-pack-1',
          sourceCode: 'SYN-HS-CTNI',
          sourceDisplay: '合成高敏肌钙蛋白I',
          sourceSystem: 'urn:clinmesh:synthetic',
          targetConceptCode: '89579-7',
          version: '1.0.0',
        },
      ],
      nodes: [
        {
          code: 'syn-cad-subtype',
          displayZh: '合成冠脉亚型',
          domain: 'diagnosis',
          layer: 'disease-pack',
          packId: 'syn-pack',
          parentCode: 'coronary-artery-disease',
          synonyms: [],
        },
      ],
      version: 'pack-1.0.0',
    }
    const hospitalLayer: ConceptVocabulary = {
      mappings: [
        {
          effectiveDate: '2026-07-01',
          hospitalId: 'hosp-alpha',
          id: 'hosp-map-leaf',
          relation: 'exact',
          reviewStatus: 'approved',
          reviewerId: 'rev-hosp-1',
          sourceCode: 'HOSP-LAB-HSCTNI',
          sourceDisplay: '本院检验高敏肌钙蛋白',
          sourceSystem: 'urn:hosp:alpha',
          targetConceptCode: 'hosp-leaf-troponin',
          version: '1.0.0',
        },
      ],
      nodes: [
        {
          code: 'hosp-leaf-troponin',
          displayZh: '本院高敏肌钙蛋白检测叶节点',
          domain: 'laboratory',
          hospitalId: 'hosp-alpha',
          layer: 'hospital',
          parentCode: '89579-7',
          synonyms: ['本院hs-cTnI'],
        },
      ],
      version: 'hosp-1.0.0',
    }

    const merged = mergeThreeLayerConceptVocabulary({ hospitalLayer, packLayer })
    expect(merged.nodes.some(n => n.code === 'syn-cad-subtype')).toBe(true)
    expect(merged.nodes.some(n => n.code === 'hosp-leaf-troponin')).toBe(true)
    expect(getConceptAncestors('hosp-leaf-troponin', merged)).toEqual(['89579-7', 'cardiac-troponin'])

    // Reject pack overwriting public node
    expect(() => mergeThreeLayerConceptVocabulary({
      packLayer: {
        mappings: [],
        nodes: [{
          code: '2160-0',
          displayZh: '覆盖血清肌酐',
          domain: 'laboratory',
          layer: 'disease-pack',
          parentCode: null,
          synonyms: [],
        }],
        version: 'bad',
      },
    })).toThrow(ConceptVocabularyError)

    // Reject hospital node acting as parentCode (even for another hospital node!)
    expect(() => mergeThreeLayerConceptVocabulary({
      hospitalLayer: {
        mappings: [],
        nodes: [
          {
            code: 'hosp-parent',
            displayZh: '医院父节点',
            domain: 'laboratory',
            layer: 'hospital',
            parentCode: '2160-0',
            synonyms: [],
          },
          {
            code: 'hosp-child',
            displayZh: '医院子节点',
            domain: 'laboratory',
            layer: 'hospital',
            parentCode: 'hosp-parent',
            synonyms: [],
          },
        ],
        version: 'bad-hosp-parent',
      },
    })).toThrow(ConceptVocabularyError)

    // Reject hospital declaring layer !== 'hospital'
    expect(() => mergeThreeLayerConceptVocabulary({
      hospitalLayer: {
        mappings: [],
        nodes: [{
          code: 'hosp-wrong-layer',
          displayZh: '错误层级',
          domain: 'laboratory',
          layer: 'disease-pack',
          parentCode: '2160-0',
          synonyms: [],
        }],
        version: 'bad-layer',
      },
    })).toThrow(ConceptVocabularyError)

    // Reject cycle in pack layer
    expect(() => mergeThreeLayerConceptVocabulary({
      packLayer: {
        mappings: [],
        nodes: [
          { code: 'cycle-a', displayZh: '环A', domain: 'diagnosis', layer: 'disease-pack', parentCode: 'cycle-b', synonyms: [] },
          { code: 'cycle-b', displayZh: '环B', domain: 'diagnosis', layer: 'disease-pack', parentCode: 'cycle-a', synonyms: [] },
        ],
        version: 'bad-cycle',
      },
    })).toThrow(ConceptVocabularyError)

    // Reject missing parentCode
    expect(() => mergeThreeLayerConceptVocabulary({
      packLayer: {
        mappings: [],
        nodes: [{
          code: 'orphan-node',
          displayZh: '缺失父节点',
          domain: 'diagnosis',
          layer: 'disease-pack',
          parentCode: 'non-existent-parent',
          synonyms: [],
        }],
        version: 'bad-parent',
      },
    })).toThrow(ConceptVocabularyError)

    // Reject mapping pointing to unknown targetConceptCode
    expect(() => mergeThreeLayerConceptVocabulary({
      packLayer: {
        mappings: [{
          effectiveDate: '2026-01-01',
          id: 'bad-target-map',
          relation: 'exact',
          reviewStatus: 'approved',
          reviewerId: 'rev-1',
          sourceCode: 'X',
          sourceDisplay: 'X',
          sourceSystem: 'urn:test',
          targetConceptCode: 'unknown-target',
          version: '1.0.0',
        }],
        nodes: [],
        version: 'bad-map',
      },
    })).toThrow(ConceptVocabularyError)
  })

  it('restricts scoring/red-line strictly to approved+exact+effective mappings while close/broader/unapproved never qualify', () => {
    const vocab = mergeThreeLayerConceptVocabulary({
      packLayer: {
        mappings: [
          {
            effectiveDate: '2026-06-01',
            id: 'map-close-troponin',
            relation: 'close',
            reviewStatus: 'approved',
            reviewerId: 'rev-1',
            sourceCode: '10839-9',
            sourceDisplay: '常规cTnI',
            sourceSystem: 'http://loinc.org',
            targetConceptCode: '89579-7',
            version: '1.0.0',
          },
          {
            effectiveDate: '2026-06-01',
            id: 'map-exact-approved',
            relation: 'exact',
            reviewStatus: 'approved',
            reviewerId: 'rev-1',
            sourceCode: 'SYN-HS-CTNI',
            sourceDisplay: '合成高敏肌钙蛋白I',
            sourceSystem: 'urn:syn',
            targetConceptCode: '89579-7',
            version: '1.0.0',
          },
          {
            effectiveDate: '2026-06-01',
            id: 'map-exact-proposed',
            relation: 'exact',
            reviewStatus: 'proposed',
            reviewerId: null,
            sourceCode: 'SYN-PROP-CTNI',
            sourceDisplay: '待审核高敏肌钙蛋白I',
            sourceSystem: 'urn:syn',
            targetConceptCode: '89579-7',
            version: '1.0.0',
          },
          {
            effectiveDate: '2026-06-01',
            id: 'map-exact-reviewed-only',
            relation: 'exact',
            reviewStatus: 'reviewed',
            reviewerId: 'rev-1',
            sourceCode: 'SYN-REV-CTNI',
            sourceDisplay: '仅初审高敏肌钙蛋白I',
            sourceSystem: 'urn:syn',
            targetConceptCode: '89579-7',
            version: '1.0.0',
          },
          {
            effectiveDate: '2026-06-01',
            id: 'map-exact-deprecated',
            relation: 'exact',
            reviewStatus: 'deprecated',
            reviewerId: 'rev-1',
            sourceCode: 'SYN-DEP-CTNI',
            sourceDisplay: '废止高敏肌钙蛋白I',
            sourceSystem: 'urn:syn',
            targetConceptCode: '89579-7',
            version: '1.0.0',
          },
          {
            effectiveDate: '2026-10-01',
            id: 'map-exact-future',
            relation: 'exact',
            reviewStatus: 'approved',
            reviewerId: 'rev-1',
            sourceCode: 'SYN-FUT-CTNI',
            sourceDisplay: '未生效高敏肌钙蛋白I',
            sourceSystem: 'urn:syn',
            targetConceptCode: '89579-7',
            version: '1.0.0',
          },
          {
            effectiveDate: '2026-06-01',
            id: 'map-broader',
            relation: 'broader',
            reviewStatus: 'approved',
            reviewerId: 'rev-1',
            sourceCode: 'SYN-BROAD',
            sourceDisplay: '泛心肌标志物',
            sourceSystem: 'urn:syn',
            targetConceptCode: '89579-7',
            version: '1.0.0',
          },
        ],
        nodes: [],
        version: 'vocab-test',
      },
    })

    const closeEligibility = evaluateConceptMappingEligibility(
      vocab.mappings.find(m => m.id === 'map-close-troponin')!,
      { asOfDate: '2026-08-24' },
    )
    expect(closeEligibility.eligibleForScoreAndRedLine).toBe(false)
    expect(closeEligibility.usableForHint).toBe(true)
    expect(closeEligibility.reasonCode).toBe('MAPPING_CLOSE_HINT_ONLY')
    expect(closeEligibility.explanationZh).toBe('仅作为相近映射提示，不参与临床算分与红线拦截')

    const futureEligibility = evaluateConceptMappingEligibility(
      vocab.mappings.find(m => m.id === 'map-exact-future')!,
      { asOfDate: '2026-08-24' },
    )
    expect(futureEligibility.eligibleForScoreAndRedLine).toBe(false)
    expect(futureEligibility.usableForHint).toBe(false)
    expect(futureEligibility.reasonCode).toBe('MAPPING_NOT_EFFECTIVE')

    const ledger = makeLedger([
      makeFact({
        category: 'laboratory',
        factId: 'fact-conv-ctni',
        itemCode: { code: '10839-9', display: '常规cTnI', system: 'http://loinc.org' },
        value: { normalizedValue: { unit: 'ng/mL', value: 0.15 }, rawText: '0.15 ng/mL' },
      }),
      makeFact({
        category: 'laboratory',
        factId: 'fact-proposed-ctni',
        itemCode: { code: 'SYN-PROP-CTNI', display: '待审hs-cTnI', system: 'urn:syn' },
        value: { normalizedValue: { unit: 'ng/L', value: 80 }, rawText: '80 ng/L' },
      }),
      makeFact({
        category: 'laboratory',
        factId: 'fact-reviewed-ctni',
        itemCode: { code: 'SYN-REV-CTNI', display: '初审hs-cTnI', system: 'urn:syn' },
        value: { normalizedValue: { unit: 'ng/L', value: 85 }, rawText: '85 ng/L' },
      }),
      makeFact({
        category: 'laboratory',
        factId: 'fact-deprecated-ctni',
        itemCode: { code: 'SYN-DEP-CTNI', display: '废止hs-cTnI', system: 'urn:syn' },
        value: { normalizedValue: { unit: 'ng/L', value: 90 }, rawText: '90 ng/L' },
      }),
      makeFact({
        category: 'laboratory',
        factId: 'fact-future-ctni',
        itemCode: { code: 'SYN-FUT-CTNI', display: '未来hs-cTnI', system: 'urn:syn' },
        value: { normalizedValue: { unit: 'ng/L', value: 95 }, rawText: '95 ng/L' },
      }),
      makeFact({
        category: 'laboratory',
        factId: 'fact-broad',
        itemCode: { code: 'SYN-BROAD', display: '泛心肌标志物', system: 'urn:syn' },
        value: { normalizedValue: { unit: 'ng/L', value: 70 }, rawText: '70 ng/L' },
      }),
      makeFact({
        category: 'laboratory',
        factId: 'fact-exact-hs-ctni',
        itemCode: { code: 'SYN-HS-CTNI', display: '合成高敏肌钙蛋白I', system: 'urn:syn' },
        value: { normalizedValue: { unit: 'ng/L', value: 120 }, rawText: '120 ng/L' },
      }),
    ])

    // Scoring/red-line mode accepts ONLY approved+exact+effective ('fact-exact-hs-ctni')
    const scoringRes = resolveLedgerFactsForConcept({
      asOfDate: '2026-08-24',
      ledger,
      mode: 'scoring-or-redline',
      targetConceptCode: '89579-7',
      vocabulary: vocab,
    })
    expect(scoringRes.facts.map(f => f.factId)).toEqual(['fact-exact-hs-ctni'])
    expect(scoringRes.hintOnlyMatches.map(m => m.fact.factId)).toEqual(
      expect.arrayContaining(['fact-conv-ctni', 'fact-broad']),
    )
    expect(scoringRes.excludedMatches.map(m => m.fact.factId)).toEqual(
      expect.arrayContaining([
        'fact-conv-ctni',
        'fact-proposed-ctni',
        'fact-reviewed-ctni',
        'fact-deprecated-ctni',
        'fact-future-ctni',
        'fact-broad',
      ]),
    )

    // Hint mode exposes approved close/broader hints, still blocks proposed/reviewed/deprecated/future
    const hintRes = resolveLedgerFactsForConcept({
      asOfDate: '2026-08-24',
      ledger,
      mode: 'hint',
      targetConceptCode: '89579-7',
      vocabulary: vocab,
    })
    expect(hintRes.facts.map(f => f.factId)).toEqual([
      'fact-conv-ctni',
      'fact-broad',
      'fact-exact-hs-ctni',
    ])

    // Trigger evaluation with vocabulary enforces exact+approved+effective rule too!
    const closeOnlyLedger = makeLedger([ledger.facts[0]!])
    const triggerBlocked = evaluatePackTrigger(
      { category: 'laboratory', itemCodes: ['89579-7'], kind: 'fact', presence: 'present', requireEligible: true },
      closeOnlyLedger,
      { asOf: '2026-08-24T12:00:00+08:00', vocabulary: vocab },
    )
    expect(triggerBlocked.matched).toBe(false)

    const exactLedger = makeLedger([ledger.facts[6]!])
    const triggerAllowed = evaluatePackTrigger(
      { category: 'laboratory', itemCodes: ['89579-7'], kind: 'fact', presence: 'present', requireEligible: true },
      exactLedger,
      { asOf: '2026-08-24T12:00:00+08:00', vocabulary: vocab },
    )
    expect(triggerAllowed.matched).toBe(true)
    expect(triggerAllowed.matchedFactIds).toEqual(['fact-exact-hs-ctni'])
  })

  it('expands search queries with approved exact Chinese medical synonyms only', () => {
    const vocabWithUnapproved = mergeThreeLayerConceptVocabulary({
      packLayer: {
        mappings: [
          {
            effectiveDate: '2026-06-01',
            id: 'unapproved-mi-alias',
            relation: 'exact',
            reviewStatus: 'proposed',
            reviewerId: null,
            sourceCode: 'UNAPPROVED-MI-CODE',
            sourceDisplay: '未审核心梗别名',
            sourceSystem: 'urn:syn',
            targetConceptCode: 'myocardial-infarction',
            version: '1.0.0',
          },
          {
            effectiveDate: '2026-06-01',
            id: 'close-mi-alias',
            relation: 'close',
            reviewStatus: 'approved',
            reviewerId: 'rev-1',
            sourceCode: 'CLOSE-CHEST-PAIN',
            sourceDisplay: '心前区不适',
            sourceSystem: 'urn:syn',
            targetConceptCode: 'myocardial-infarction',
            version: '1.0.0',
          },
        ],
        nodes: [],
        version: '1.0.0',
      },
    })

    const miExpanded = expandSearchQueryWithApprovedSynonyms('心梗', vocabWithUnapproved)
    expect(miExpanded).toEqual(expect.arrayContaining(['心梗', '心肌梗死', 'myocardial-infarction', 'MI']))
    expect(miExpanded).not.toContain('UNAPPROVED-MI-CODE')
    expect(miExpanded).not.toContain('未审核心梗别名')
    expect(miExpanded).not.toContain('心前区不适')

    const cadExpanded = expandSearchQueryWithApprovedSynonyms('冠心病', vocabWithUnapproved)
    expect(cadExpanded).toEqual(expect.arrayContaining(['冠心病', '冠状动脉粥样硬化性心脏病', 'coronary-artery-disease']))

    const cadFullExpanded = expandSearchQueryWithApprovedSynonyms('冠状动脉粥样硬化性心脏病', vocabWithUnapproved)
    expect(cadFullExpanded).toContain('冠心病')

    // Non-public disease-pack node.synonyms cannot trigger expansion without approved+exact mapping,
    // and mappings effective in the future are excluded at earlier asOfDate
    const datedAndScopedVocab = mergeThreeLayerConceptVocabulary({
      packLayer: {
        mappings: [
          {
            effectiveDate: '2026-10-01',
            id: 'future-mi-alias',
            relation: 'exact',
            reviewStatus: 'approved',
            reviewerId: 'rev-1',
            sourceCode: 'FUTURE-MI',
            sourceDisplay: '未来心梗同义词',
            sourceSystem: 'urn:syn',
            targetConceptCode: 'myocardial-infarction',
            version: '1.0.0',
          },
        ],
        nodes: [{
          code: 'pack-scoped-syndrome',
          displayZh: '包级自定义综合征',
          domain: 'diagnosis',
          layer: 'disease-pack',
          parentCode: 'coronary-artery-disease',
          synonyms: ['未批准节点别名'],
        }],
        version: '1.0.0',
      },
    })
    expect(expandSearchQueryWithApprovedSynonyms('心梗', datedAndScopedVocab, { asOfDate: '2026-08-24' })).not.toContain('未来心梗同义词')
    expect(expandSearchQueryWithApprovedSynonyms('心梗', datedAndScopedVocab, { asOfDate: '2026-10-05' })).toContain('未来心梗同义词')
    expect(expandSearchQueryWithApprovedSynonyms('未批准节点别名', datedAndScopedVocab)).toEqual(['未批准节点别名'])

    // validateAndNormalizeVocabularyOverride rejects mutated public hierarchy
    const tamperedPublicVocab: ConceptVocabulary = {
      ...PUBLIC_CONCEPT_VOCABULARY,
      nodes: [
        ...PUBLIC_CONCEPT_VOCABULARY.nodes.filter(n => n.code !== '89579-7'),
        {
          code: '89579-7',
          displayZh: '高敏肌钙蛋白 I',
          domain: 'laboratory',
          layer: 'public',
          parentCode: null,
          synonyms: [],
        },
      ],
    }
    expect(() => validateAndNormalizeVocabularyOverride(tamperedPublicVocab)).toThrow(ConceptVocabularyError)
    expect(resolveEffectiveConceptVocabulary()).toBe(PUBLIC_CONCEPT_VOCABULARY)
  })

  it('validates embedded conceptVocabulary inside DiseasePack on load', () => {
    expect(() => validateAndParseDiseasePack({
      conceptVocabulary: {
        mappings: [],
        nodes: [{
          code: '2160-0',
          displayZh: '篡改血清肌酐',
          domain: 'laboratory',
          layer: 'disease-pack',
          parentCode: null,
          synonyms: [],
        }],
        version: '1.0.0',
      },
      examSuite: {
        cases: [{ caseId: 'c1', expectedActive: true, titleZh: '测试' }],
        passThreshold: 0.8,
      },
      manifest: {
        dependencies: [],
        formatVersion: 2,
        id: 'bad-vocab-pack',
        operators: [],
        packType: 'recognition',
        platformVersionRange: '>=0.1.0',
        publisher: 'clinmesh-test',
        referenceDataDependencies: [],
        signingKeyId: null,
        specialty: 'synthetic-medicine',
        status: 'active',
        supportedTasks: ['triage'],
        terminologyDependencies: [],
        titleEn: 'Bad Vocab Pack',
        titleZh: '非法词表包',
        version: '1.0.0',
      },
      recognitionCard: {
        differentialPackIds: [],
        escalationGuidanceZh: '转诊提示',
        id: 'card-1',
        summaryZh: '摘要',
        titleZh: '标题',
      },
      toolPolicy: { allowedTools: ['outpatient.disease-packs.read'], forbiddenActions: [] },
      triggers: [{
        condition: { category: 'diagnosis', itemCodes: ['SYN-DX-01'], kind: 'fact', presence: 'present', requireEligible: true },
        id: 't1',
      }],
    })).toThrow(ConceptVocabularyError)
  })

  it('recognizes rejected mappings and evaluates historical as-of-date eligibility via approvedAt and deprecatedAt', () => {
    const rejected = evaluateConceptMappingEligibility({
      effectiveDate: '2026-06-01',
      id: 'map-rejected',
      relation: 'exact',
      reviewStatus: 'rejected',
      reviewerId: 'rev-admin-1',
      sourceCode: 'HOSP-REJ-01',
      sourceDisplay: '已驳回本地编码',
      sourceSystem: 'urn:hosp:local',
      targetConceptCode: '2160-0',
      version: '1.0.0',
    }, { asOfDate: '2026-08-24' })
    expect(rejected).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_REJECTED',
      reviewStatus: 'rejected',
      usableForHint: false,
    })

    const historicalMapping = {
      approvedAt: '2026-06-05T02:00:00Z',
      deprecatedAt: '2026-08-10T02:00:00Z',
      effectiveDate: '2026-06-01',
      id: 'map-hist-v1',
      relation: 'exact' as const,
      reviewStatus: 'deprecated' as const,
      reviewerId: 'rev-admin-1',
      sourceCode: 'HOSP-HIST-01',
      sourceDisplay: '历史版本肌酐',
      sourceSystem: 'urn:hosp:local',
      targetConceptCode: '2160-0',
      version: '1.0.0',
    }

    // Before effectiveDate -> MAPPING_NOT_EFFECTIVE
    expect(evaluateConceptMappingEligibility(historicalMapping, { asOfDate: '2026-05-31' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_EFFECTIVE',
      usableForHint: false,
    })
    // Between effectiveDate and approvedAt -> MAPPING_NOT_APPROVED
    expect(evaluateConceptMappingEligibility(historicalMapping, { asOfDate: '2026-06-03' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_APPROVED',
      usableForHint: false,
    })
    // Within [approvedAt, deprecatedAt) -> ELIGIBLE_EXACT
    expect(evaluateConceptMappingEligibility(historicalMapping, { asOfDate: '2026-06-05' })).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
      usableForHint: true,
    })
    expect(evaluateConceptMappingEligibility(historicalMapping, { asOfDate: '2026-08-09' })).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
      usableForHint: true,
    })
    // On or after deprecatedAt -> MAPPING_DEPRECATED
    expect(evaluateConceptMappingEligibility(historicalMapping, { asOfDate: '2026-08-10' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_DEPRECATED',
      usableForHint: false,
    })
    // Omitting asOfDate evaluates current state -> MAPPING_DEPRECATED
    expect(evaluateConceptMappingEligibility(historicalMapping)).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_DEPRECATED',
      usableForHint: false,
    })

    // Currently approved mapping with approvedAt later than asOfDate is not yet approved historically
    const newlyApproved = {
      approvedAt: '2026-08-20T01:00:00Z',
      effectiveDate: '2026-08-01',
      id: 'map-new-v2',
      relation: 'exact' as const,
      reviewStatus: 'approved' as const,
      reviewerId: 'rev-admin-2',
      sourceCode: 'HOSP-HIST-01',
      sourceDisplay: '新版肌酐',
      sourceSystem: 'urn:hosp:local',
      targetConceptCode: '2160-0',
      version: '2.0.0',
    }
    expect(evaluateConceptMappingEligibility(newlyApproved, { asOfDate: '2026-08-15' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_APPROVED',
      usableForHint: false,
    })
    expect(evaluateConceptMappingEligibility(newlyApproved, { asOfDate: '2026-08-20' })).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
      usableForHint: true,
    })

    // Static mapping without approvedAt/deprecatedAt preserves static effectiveDate behavior
    const staticDeprecated = {
      effectiveDate: '2026-06-01',
      id: 'map-static-dep',
      relation: 'exact' as const,
      reviewStatus: 'deprecated' as const,
      reviewerId: 'rev-static',
      sourceCode: 'HOSP-STATIC-01',
      sourceDisplay: '静态废弃映射',
      sourceSystem: 'urn:hosp:local',
      targetConceptCode: '2160-0',
      version: '1.0.0',
    }
    expect(evaluateConceptMappingEligibility(staticDeprecated, { asOfDate: '2026-07-01' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_DEPRECATED',
      usableForHint: false,
    })
  })

  it('enforces exact ISO timestamp granularity for approvedAt and deprecatedAt while keeping calendar-date semantics for effectiveDate', () => {
    const sameDayMapping = {
      approvedAt: '2026-08-24T11:00:00+08:00',
      deprecatedAt: '2026-08-24T16:00:00+08:00',
      effectiveDate: '2026-08-24',
      id: 'map-same-day-ts',
      relation: 'exact' as const,
      reviewStatus: 'deprecated' as const,
      reviewerId: 'rev-admin-ts',
      sourceCode: 'HOSP-TS-CR',
      sourceDisplay: '同日审批与作废肌酐',
      sourceSystem: 'urn:hosp:local',
      targetConceptCode: '2160-0',
      version: '1.0.0',
    }

    // Previous business day -> effectiveDate not reached
    expect(evaluateConceptMappingEligibility(sameDayMapping, { asOfDate: '2026-08-23T23:59:59+08:00' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_EFFECTIVE',
      usableForHint: false,
    })
    // Same day at 09:00, BEFORE 11:00 approval -> MAPPING_NOT_APPROVED (must not leak earlier on same day!)
    expect(evaluateConceptMappingEligibility(sameDayMapping, { asOfDate: '2026-08-24T09:00:00+08:00' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_NOT_APPROVED',
      usableForHint: false,
    })
    // At exact 11:00 approval and 11:30 -> ELIGIBLE_EXACT
    expect(evaluateConceptMappingEligibility(sameDayMapping, { asOfDate: '2026-08-24T11:00:00+08:00' })).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
      usableForHint: true,
    })
    expect(evaluateConceptMappingEligibility(sameDayMapping, { asOfDate: '2026-08-24T11:30:00+08:00' })).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
      usableForHint: true,
    })
    // Before 16:00 deprecation -> still historically active
    expect(evaluateConceptMappingEligibility(sameDayMapping, { asOfDate: '2026-08-24T15:59:59+08:00' })).toMatchObject({
      eligibleForScoreAndRedLine: true,
      reasonCode: 'ELIGIBLE_EXACT',
      usableForHint: true,
    })
    // At and after 16:00 deprecation -> MAPPING_DEPRECATED
    expect(evaluateConceptMappingEligibility(sameDayMapping, { asOfDate: '2026-08-24T16:00:00+08:00' })).toMatchObject({
      eligibleForScoreAndRedLine: false,
      reasonCode: 'MAPPING_DEPRECATED',
      usableForHint: false,
    })

    // Same-day currently-approved mapping (no deprecatedAt) checked via resolveLedgerFactsForConcept
    const activeSameDay = {
      approvedAt: '2026-08-24T11:00:00+08:00',
      effectiveDate: '2026-08-24',
      id: 'map-same-day-active',
      relation: 'exact' as const,
      reviewStatus: 'approved' as const,
      reviewerId: 'rev-admin-ts',
      sourceCode: 'HOSP-TS-CR-ACTIVE',
      sourceDisplay: '同日批准肌酐',
      sourceSystem: 'urn:hosp:local',
      targetConceptCode: '2160-0',
      version: '1.0.0',
    }
    const vocab = resolveEffectiveConceptVocabulary({
      hospitalLayer: {
        mappings: [activeSameDay],
        nodes: [],
        version: 'hosp-ts-1.0.0',
      },
    })
    const makeLedgerAt = (evaluatedAsOf: string) => evaluateClinicalFactLedger({
      patientId: 'pat-ts',
      subjectKind: 'outpatient',
      subjectId: 'case-ts',
      evaluatedAsOf,
      candidates: [{
        factId: 'fact:hosp:Observation:obs-ts-cr:1',
        category: 'laboratory',
        itemCode: { code: 'HOSP-TS-CR-ACTIVE', system: 'urn:hosp:local', display: '同日批准肌酐' },
        value: { rawText: '95 umol/L', normalizedValue: { value: 95, unit: 'umol/L' } },
        method: null,
        specimenOrSite: null,
        orderedAt: '2026-08-24T08:00:00+08:00',
        effectiveAt: '2026-08-24T08:30:00+08:00',
        reportedAt: '2026-08-24T08:45:00+08:00',
        provenance: { recordType: 'Observation', recordId: 'obs-ts-cr', recordVersion: '1', sourceSystemId: 'hosp-lis' },
        institutionScope: 'local',
        recordStatus: 'final',
        presence: 'present',
        supersedesFactId: null,
        verificationStatus: 'not-applicable',
        ingestedAt: '2026-08-24T08:50:00+08:00',
        mappingVersion: '1.0.0',
      }],
    })

    const beforeApprovalRes = resolveLedgerFactsForConcept({
      ledger: makeLedgerAt('2026-08-24T09:00:00+08:00'),
      mode: 'scoring-or-redline',
      targetConceptCode: '2160-0',
      vocabulary: vocab,
    })
    expect(beforeApprovalRes.facts).toHaveLength(0)
    expect(beforeApprovalRes.excludedMatches[0]?.eligibility.reasonCode).toBe('MAPPING_NOT_APPROVED')

    const afterApprovalRes = resolveLedgerFactsForConcept({
      ledger: makeLedgerAt('2026-08-24T11:30:00+08:00'),
      mode: 'scoring-or-redline',
      targetConceptCode: '2160-0',
      vocabulary: vocab,
    })
    expect(afterApprovalRes.facts).toHaveLength(1)
    expect(afterApprovalRes.matchedConceptCodes).toEqual(['2160-0'])
  })
})
