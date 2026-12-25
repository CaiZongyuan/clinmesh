import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  clinicalPromptCardSchema,
  clinicalPromptDismissBodySchema,
} from '../src/clinical-prompt-cards.ts'
import {
  CLINICAL_FACT_CATEGORIES,
  clinicalFactLedgerSchema,
  clinicalFactSchema,
  clinicalFactVerificationResponseSchema,
  DEFAULT_CLINICAL_FACT_HOSPITAL_ID,
  DEFAULT_CLINICAL_FACT_MAPPING_VERSION,
  inpatientClinicalFactLedgerQuerySchema,
  inpatientClinicalFactVerificationInputSchema,
  KNOWN_CLINICAL_FACT_SOURCE_SYSTEMS,
  outpatientClinicalFactLedgerQuerySchema,
  outpatientClinicalFactVerificationInputSchema,
} from '../src/clinical-fact-ledger.ts'

describe('clinical-fact-ledger contracts', () => {
  it('accepts a valid ClinicalFact across all 14 mandatory fields and verification envelope', () => {
    const sampleFact = {
      factId: 'fact:clinmesh-his-fhir:Observation:obs-1:1',
      category: 'laboratory',
      itemCode: {
        code: '89579-7',
        system: 'http://loinc.org',
        display: '高敏肌钙蛋白I (hs-cTnI)',
      },
      value: {
        rawText: '45.2 ng/L',
        normalizedValue: { value: 45.2, unit: 'ng/L' },
      },
      method: 'hs-cTnI',
      specimenOrSite: {
        label: '静脉血',
        specimenId: 'spec-1',
      },
      orderedAt: '2026-08-24T08:00:00+08:00',
      effectiveAt: '2026-08-24T08:30:00+08:00',
      reportedAt: '2026-08-24T09:00:00+08:00',
      provenance: {
        recordType: 'Observation',
        recordId: 'obs-1',
        recordVersion: '1',
        sourceSystemId: 'clinmesh-his-fhir',
      },
      institutionScope: 'local',
      recordStatus: 'final',
      presence: 'present',
      relation: {
        supersedesFactId: null,
        supersededByFactId: null,
      },
      verificationStatus: 'not-applicable',
      ingestedAt: '2026-08-24T09:00:00+08:00',
      mappingVersion: DEFAULT_CLINICAL_FACT_MAPPING_VERSION,
      qualityFlags: [],
      suspiciousReasons: [],
      conflictingFactIds: [],
      requiresRecheckPrompt: false,
      validityDays: 90,
      isExpiredAtAsOf: false,
      clinicianVerification: {
        verified: false,
        verifiedAt: null,
        verifiedByActorId: null,
        verifiedByPractitionerId: null,
        note: null,
      },
      eligibleForScoringAndRedLine: true,
      ineligibleReasons: [],
    }

    const parsed = clinicalFactSchema.parse(sampleFact)
    expect(parsed.factId).toBe(sampleFact.factId)

    const ledger = clinicalFactLedgerSchema.parse({
      trace: {
        hospitalId: DEFAULT_CLINICAL_FACT_HOSPITAL_ID,
        evaluatedAsOf: '2026-08-24T10:00:00+08:00',
        mappingVersion: DEFAULT_CLINICAL_FACT_MAPPING_VERSION,
      },
      patientId: 'pat-1',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      includeSuperseded: false,
      facts: [parsed],
      summary: {
        totalFacts: 1,
        eligibleCount: 1,
        suspiciousCount: 0,
        conflictCount: 0,
        externalUnverifiedCount: 0,
        verifiedExternalCount: 0,
        expiredCount: 0,
        supersededCount: 0,
        notAskedCount: 0,
      },
    })
    expect(ledger.facts).toHaveLength(1)
  })

  it('covers all 8 categories and reserved source system ids', () => {
    expect(CLINICAL_FACT_CATEGORIES).toEqual([
      'diagnosis',
      'allergy',
      'laboratory',
      'examination',
      'vital-sign',
      'medication',
      'procedure',
      'bedside-questionnaire',
    ])
    expect(KNOWN_CLINICAL_FACT_SOURCE_SYSTEMS).toEqual([
      'clinmesh-his-fhir',
      'clinmesh-visible-source-history',
      'clinmesh-bedside-questionnaire',
      'clinmesh-previsit-intake',
      'clinmesh-ambient-scribe',
      'clinmesh-followup-reply',
      'clinmesh-external-manual-entry',
    ])
  })

  it('produces JSON Schemas cleanly for CLI and OpenAPI compatibility', () => {
    expect(() => z.toJSONSchema(outpatientClinicalFactLedgerQuerySchema)).not.toThrow()
    expect(() => z.toJSONSchema(inpatientClinicalFactLedgerQuerySchema)).not.toThrow()
    expect(() => z.toJSONSchema(outpatientClinicalFactVerificationInputSchema)).not.toThrow()
    expect(() => z.toJSONSchema(inpatientClinicalFactVerificationInputSchema)).not.toThrow()
    expect(() => z.toJSONSchema(clinicalFactLedgerSchema)).not.toThrow()
    expect(() => z.toJSONSchema(clinicalFactVerificationResponseSchema)).not.toThrow()
  })

  it('rejects unknown keys and invalid categories strictly', () => {
    expect(() => clinicalFactSchema.parse({
      factId: 'f1',
      category: 'unknown-category',
    })).toThrow()

    expect(() => outpatientClinicalFactVerificationInputSchema.parse({
      caseId: 'case-1',
      factId: 'fact-1',
      extra: 'forbidden',
    })).toThrow()
  })

  it('accepts untruncated long factId values, per-item rule-out dismissals, and reviewed service metadata', () => {
    const longFactId = `fact:clinmesh-visible-source-history:Observation:${'x'.repeat(160)}:1`
    const longRecordId = `obs-${'r'.repeat(150)}`
    expect(outpatientClinicalFactVerificationInputSchema.parse({
      caseId: 'case-1',
      decision: 'verified',
      expectedSourceVersion: '1',
      factId: longFactId,
      note: '核对完整外部事实编号',
    }).factId).toBe(longFactId)

    expect(clinicalPromptDismissBodySchema.parse({
      note: '暂不需要继续排查该项指标',
      reasonCode: 'clinical-judgement',
      ruleOutItemId: 'd-dimer',
    }).ruleOutItemId).toBe('d-dimer')

    // 风险分层轻量忽略：非阻断识别提示卡允许省略 reasonCode / note，但显式传入不足 4 字的 note 仍被拒绝
    expect(clinicalPromptDismissBodySchema.parse({
      packId: 'familial-hypercholesterolemia',
      timing: 'encounter-open',
    })).toEqual({
      packId: 'familial-hypercholesterolemia',
      timing: 'encounter-open',
    })
    expect(clinicalPromptDismissBodySchema.safeParse({
      note: '太短',
      timing: 'encounter-open',
    }).success).toBe(false)

    const parsedCard = clinicalPromptCardSchema.parse({
      basedOnFactVersions: [{
        factId: longFactId,
        itemCode: '13457-7',
        recordId: longRecordId,
        recordType: 'Observation',
        recordVersion: '1',
      }],
      cardId: 'encounter-open:rule-out:coronary-cad:chest-pain',
      category: 'rule-out-checklist',
      detail: '核对胸痛高危排查清单',
      diseaseNameZh: '急性冠脉综合征 / 冠心病',
      indicator: 'warning',
      knowledgeSnapshotVersion: '1.0.0',
      knowledgeStatus: 'published',
      packId: 'coronary-cad',
      packVersion: '1.0.0',
      ruleOutItems: [{
        allowedIndicationCodes: ['chest-pain'],
        catalogItemId: 'lab-ddimer',
        catalogItemKind: 'laboratory',
        dismissal: {
          auditId: 'aud-1',
          dismissedAt: '2026-08-24T10:00:00+08:00',
          dismissedByActorId: 'doc-1',
          note: '临床已结合病程评估暂免查',
          reasonCode: 'clinical-judgement',
        },
        id: 'd-dimer',
        itemCodes: ['48065-7', '0501703A'],
        labelZh: 'D-二聚体',
        latestResult: {
          abnormal: false,
          count: 1,
          factId: longFactId,
          observedAt: '2026-08-24T09:30:00+08:00',
          requiredCount: 2,
          summaryZh: '第 1 次 7 ng/L 正常',
          valueText: '7 ng/L',
        },
        noteZh: '需 2 次正常；未核对两次采血间隔与胸痛发作时间，请结合临床判断',
        purposeZh: '排查肺栓塞',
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
        status: 'not-ordered',
      }],
      source: { label: '冠心病路径' },
      suggestions: [{
        actionKind: 'draft-order',
        allowedIndicationCodes: ['secondary-hyperlipidemia'],
        catalogItemId: 'lab-tsh',
        catalogItemKind: 'laboratory',
        id: 'fh-workup-tsh',
        isDraftOnly: true,
        itemCodes: ['1200604A'],
        labelZh: '促甲状腺激素测定',
        reviewedService: {
          id: 'lab-tsh',
          outpatientBilling: null,
          version: 1,
        },
      }],
      summary: '高危胸痛排查清单',
      timing: 'encounter-open',
    })
    expect(parsedCard.diseaseNameZh).toBe('急性冠脉综合征 / 冠心病')
    expect(parsedCard.basedOnFactVersions[0]?.factId).toBe(longFactId)
    expect(parsedCard.ruleOutItems[0]?.dismissal?.reasonCode).toBe('clinical-judgement')
    expect(parsedCard.ruleOutItems[0]?.noteZh).toBe('需 2 次正常；未核对两次采血间隔与胸痛发作时间，请结合临床判断')
    expect(parsedCard.ruleOutItems[0]?.latestResult).toMatchObject({
      abnormal: false,
      count: 1,
      requiredCount: 2,
      summaryZh: '第 1 次 7 ng/L 正常',
    })
    expect(parsedCard.suggestions[0]?.allowedIndicationCodes).toEqual(['secondary-hyperlipidemia'])
  })
})
