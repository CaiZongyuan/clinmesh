import { describe, expect, it } from 'vitest'
import {
  actorKindSchema,
  caseLaboratoryCatalogSearchSchema,
  completedCaseLaboratoryRequestSchema,
  clinicalCatalogSchema,
  clinicalDocumentContentSchema,
  clinicalDocumentDraftContentSchema,
  clinicalDocumentFieldSchema,
  completeEncounterRequestSchema,
  completedCaseClinicalDocumentSchema,
  deletePrescriptionDraftRequestSchema,
  diagnosisConfirmationSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  laboratoryRequestSchema,
  laboratoryRequestStateSchema,
  laboratoryResultSchema,
  laboratoryServiceSnapshotSchema,
  PRACTITIONER_ROLE_ERROR_CODES,
  PRACTITIONER_ROLE_HEADER,
  PRACTITIONER_ROLE_REQUIRED_ERROR_CODE,
  practitionerRoleErrorCodeSchema,
  prescriptionDraftContentSchema,
  publishLaboratoryServicesRequestSchema,
  roleCodeSchema,
  sessionContextResponseSchema,
  sessionContextSchema,
  systemRoleCodeSchema,
  worldModeSchema,
} from '../src/his.ts'
import { investigationResultContentSchema } from '../src/scenario.ts'

function completedCaseLaboratoryRequestFixture() {
  const report = {
    conclusion: 'C 反应蛋白升高。',
    diagnosticReportId: 'diagnostic-report-crp-1',
    diagnosticReportVersion: '1',
    issuedAt: '2026-08-24T09:00:00+08:00',
    revisionNumber: 1,
    results: [{
      code: '1988-5',
      display: 'C 反应蛋白',
      interpretation: 'high',
      observationId: 'observation-crp-1',
      referenceRange: { text: '0-8 mg/L' },
      unit: {
        code: 'mg/L',
        display: 'mg/L',
        system: 'http://unitsofmeasure.org',
      },
      value: 18.6,
    }],
    specimenId: 'specimen-crp-1',
    status: 'final',
  }
  return {
    report,
    request: {
      catalogItemId: 'lab-crp',
      id: 'laboratory-request-crp-1',
      indicationCode: 'fever',
      previousReports: [],
      report,
      serviceRequestId: 'service-request-crp-1',
      serviceRequestVersion: '2',
      status: 'reported',
      taskId: 'task-crp-1',
      taskVersion: '4',
      version: 4,
    },
  }
}

describe('HIS contracts', () => {
  it('keeps old documents readable and allows explicitly empty family and allergy history without inventing negatives', () => {
    const legacy = { assessment: '继续评估。', chiefComplaint: '头晕一周。', disposition: '门诊随访。',
      followUp: '加重时就诊。', historyOfPresentIllness: '站立时头晕。', physicalExamination: '神志清楚。' }
    expect(clinicalDocumentContentSchema.parse(legacy)).toEqual(legacy)
    expect(clinicalDocumentContentSchema.parse({ ...legacy, familyHistory: '  ', allergyHistory: '' }))
      .toEqual({ ...legacy, familyHistory: '', allergyHistory: '' })
    expect(clinicalDocumentDraftContentSchema.parse({ ...legacy, familyHistory: '  ', allergyHistory: '' }))
      .toEqual({ ...legacy, familyHistory: '  ', allergyHistory: '' })
    for (const schema of [clinicalDocumentContentSchema, clinicalDocumentDraftContentSchema]) {
      expect(schema.parse({ ...legacy, familyHistory: '父亲患高血压。', allergyHistory: '青霉素过敏。' })).toMatchObject({
        familyHistory: '父亲患高血压。', allergyHistory: '青霉素过敏。',
      })
      for (const field of ['familyHistory', 'allergyHistory', 'menstrualHistory', 'obstetricHistory']) {
        expect(schema.parse({ ...legacy, [field]: '患者自述相关病史。' })).toMatchObject({ [field]: '患者自述相关病史。' })
        expect(schema.safeParse({ ...legacy, [field]: '史'.repeat(4001) }).success).toBe(false)
      }
    }
    for (const field of ['familyHistory', 'allergyHistory', 'menstrualHistory', 'obstetricHistory']) {
      expect(clinicalDocumentFieldSchema.safeParse(field).success).toBe(true)
    }
  })

  it('accepts Reference IDs in completed-case laboratory facts', () => {
    expect(completedCaseLaboratoryRequestSchema.parse({
      catalogItemId: 'laboratory:white-cell-count',
      correctionSupported: false,
      id: 'laboratory-request-1',
      indicationCode: 'clinical-evaluation',
      previousReports: [],
      serviceRequestId: 'service-request-1',
      serviceRequestVersion: '1',
      status: 'issued',
      taskId: 'task-1',
      taskVersion: '1',
      version: 1,
    }).catalogItemId).toBe('laboratory:white-cell-count')
  })

  it('binds the case laboratory catalog to published Hospital Services', () => {
    const referenceConcept = {
      code: '6690-2',
      display: '白细胞计数',
      id: 'loinc:synthetic:6690-2',
      sourceLocator: 'concepts[0]',
      system: 'http://loinc.org',
      version: '2.83',
    }
    const item = {
      allowedIndicationCodes: ['clinical-evaluation'],
      componentServiceIds: [],
      doctorOrderable: true,
      executingDepartmentId: 'department-laboratory',
      id: 'hospital-laboratory-service-wbc',
      localCode: 'CM-LAB-6690-2',
      nameEn: 'White blood cell count',
      nameZh: '白细胞计数',
      priceFen: 800,
      referenceConcept,
      referenceReleaseId: 'release-1',
      reportDefinition: {
        conclusionTemplate: '白细胞计数结果已完成。',
        results: [{
          referenceConcept,
          referenceRange: { high: 10, low: 4, text: '4.0-10.0 x10^9/L' },
          unit: {
            code: '10*9/L',
            display: '10*9/L',
            system: 'http://unitsofmeasure.org',
          },
          valueType: 'quantity',
        }],
      },
      specimen: { code: 'LP7057-5', display: '血液' },
      serviceKind: 'laboratory',
      tatMinutes: 20,
      version: 1,
    }
    const search = {
      items: [item],
      page: 1,
      pageSize: 20,
      total: 1,
    }
    expect(caseLaboratoryCatalogSearchSchema.safeParse(search).success).toBe(true)
    expect(caseLaboratoryCatalogSearchSchema.safeParse({
      ...search,
      items: [referenceConcept],
    }).success).toBe(false)
  })

  it('bounds one Laboratory Service publication batch at fifty roots', () => {
    const entries = Array.from({ length: 50 }, (_, index) => ({
      conceptId: `loinc:synthetic:${index}`,
      expectedVersion: 0,
    }))
    expect(publishLaboratoryServicesRequestSchema.safeParse({ input: { entries } }).success)
      .toBe(true)
    expect(publishLaboratoryServicesRequestSchema.safeParse({
      input: { entries: [...entries, { conceptId: 'loinc:synthetic:overflow', expectedVersion: 0 }] },
    }).success).toBe(false)
  })

  it('treats confirmations created before diagnosis revisions as revision one', () => {
    const confirmation = diagnosisConfirmationSchema.parse({
      confirmedAt: '2026-08-24T09:00:00+08:00',
      entries: [{
        catalogItemId: 'diagnosis-fever',
        code: 'R50.9',
        conditionId: 'condition-1',
        conditionVersion: '1',
        display: '发热，未特指',
        role: 'primary',
        system: 'http://hl7.org/fhir/sid/icd-10',
      }],
      id: 'confirmation-1',
      provenanceId: 'provenance-1',
    })
    expect(confirmation.revisionNumber).toBe(1)
  })

  it('requires every stable Encounter completion condition with a Chinese status and navigation target', () => {
    const preview = {
      canComplete: false,
      encounterId: 'encounter-1',
      encounterVersion: '4',
      items: [
        {
          code: 'primary-diagnosis-confirmed',
          status: 'complete',
          statusText: '已确认主诊断',
          target: 'diagnosis',
        },
        {
          code: 'clinical-document-signed',
          status: 'incomplete',
          statusText: '待签署结构化病历',
          target: 'clinical-document',
        },
        {
          code: 'required-reports-acknowledged',
          status: 'complete',
          statusText: '必要报告已全部确认已阅',
          target: 'laboratory',
        },
        {
          code: 'medication-conclusion-recorded',
          status: 'incomplete',
          statusText: '待记录用药结论',
          target: 'medication-conclusion',
        },
        {
          code: 'no-pending-drafts',
          status: 'complete',
          statusText: '无未处理临床草稿',
          target: 'clinical-document',
        },
        {
          code: 'disposition-complete',
          status: 'incomplete',
          statusText: '待完善处置',
          target: 'clinical-document',
        },
        {
          code: 'follow-up-complete',
          status: 'incomplete',
          statusText: '待完善随访安排',
          target: 'clinical-document',
        },
      ],
    }

    expect(encounterCompletionPreviewSchema.safeParse(preview).success).toBe(true)
    expect(encounterCompletionPreviewSchema.safeParse({
      ...preview,
      items: [
        ...preview.items,
        {
          code: 'no-unsigned-adopted-changeset',
          status: 'incomplete',
          statusText: '存在已采纳但未签批的变更内容',
          target: 'clinical-document',
        },
        {
          code: 'structured-directives-acknowledged',
          status: 'incomplete',
          statusText: '存在待确认录入医院系统的结构化指令',
          target: 'medication-conclusion',
        },
      ],
    }).success).toBe(true)
    expect(encounterCompletionPreviewSchema.safeParse({
      ...preview,
      items: [
        ...preview.items,
        {
          code: 'no-unsigned-adopted-changeset',
          status: 'incomplete',
          statusText: '存在已采纳但未签批的变更内容',
          target: 'clinical-document',
        },
        {
          code: 'no-unsigned-adopted-changeset',
          status: 'complete',
          statusText: '无已采纳未签批变更内容',
          target: 'clinical-document',
        },
      ],
    }).success).toBe(false)
    expect(encounterCompletionPreviewSchema.safeParse({
      ...preview,
      items: preview.items.slice(0, -1),
    }).success).toBe(false)
    expect(encounterCompletionPreviewSchema.safeParse({
      ...preview,
      items: preview.items.map((item, index) => index === 0
        ? { ...item, code: 'diagnosis-ready' }
        : item),
    }).success).toBe(false)
    expect(encounterCompletionPreviewSchema.safeParse({
      ...preview,
      items: preview.items.map((item, index) => index === 0
        ? { ...item, statusText: 'Complete' }
        : item),
    }).success).toBe(false)
  })

  it('limits Encounter completion commands to the expected Encounter version', () => {
    expect(completeEncounterRequestSchema.safeParse({
      expectedVersions: { 'Encounter/encounter-1': '4' },
      input: {},
    }).success).toBe(true)
    expect(completeEncounterRequestSchema.safeParse({
      expectedVersions: { 'Encounter/encounter-1': '4' },
      input: { completeScenario: true },
    }).success).toBe(false)
    for (const expectedVersions of [
      {},
      { 'Encounter/encounter-1': '4', 'Task/task-1': '2' },
      { 'Encounter/encounter-1': '4', 'Encounter/encounter-2': '1' },
      { 'Encounter/encounter-1': 'latest' },
    ]) {
      expect(completeEncounterRequestSchema.safeParse({
        expectedVersions,
        input: {},
      }).success).toBe(false)
    }
    expect(encounterCompletionResponseSchema.safeParse({
      auditId: 'audit-1',
      data: {
        completedAt: '2026-08-25T10:30:00+08:00',
        encounterId: 'encounter-1',
        encounterVersion: '5',
        status: 'completed',
      },
      effects: [{
        kind: 'updated',
        reference: 'Encounter/encounter-1',
        versionId: '5',
      }],
      requestId: 'request-1',
      warnings: [],
    }).success).toBe(true)
  })

  it('validates FHIR expected-version records before a command is accepted', () => {
    const input = { expectedDraftVersion: 1 }
    expect(deletePrescriptionDraftRequestSchema.safeParse({
      expectedVersions: { 'Encounter/encounter-1': '4' },
      input,
    }).success).toBe(true)
    for (const expectedVersions of [
      { 'Encounter/encounter-1': 'latest' },
      { 'not-a-fhir-reference': '4' },
    ]) {
      expect(deletePrescriptionDraftRequestSchema.safeParse({
        expectedVersions,
        input,
      }).success).toBe(false)
    }
  })

  it('requires controlled course and quantity values in medication drafts', () => {
    const medication = {
      allowedCombinationIds: ['medication-acetaminophen'],
      allowedCourseDays: [5],
      allowedDoseTexts: ['75 mg'],
      allowedFrequencyCodes: ['BID'],
      allowedQuantities: [10],
      allowedRouteCodes: ['PO'],
      defaultCourseDays: 5,
      defaultDoseText: '75 mg',
      defaultFrequencyCode: 'BID',
      defaultQuantity: 10,
      defaultRouteCode: 'PO',
      id: 'medication-oseltamivir',
      nameEn: 'Oseltamivir phosphate capsules',
      nameZh: '磷酸奥司他韦胶囊',
      priceFen: 760,
      version: 1,
    }
    expect(clinicalCatalogSchema.safeParse({
      diagnoses: [],
      laboratory: [],
      medications: [medication],
      prescriptionConclusionSupported: true,
    }).success).toBe(true)
    const { allowedCourseDays: _allowedCourseDays, ...missingCourseControl } = medication
    expect(clinicalCatalogSchema.safeParse({
      diagnoses: [],
      laboratory: [],
      medications: [missingCourseControl],
      prescriptionConclusionSupported: true,
    }).success).toBe(false)
    const {
      allowedCourseDays: _legacyAllowedCourseDays,
      allowedQuantities: _legacyAllowedQuantities,
      defaultCourseDays: _legacyDefaultCourseDays,
      defaultQuantity: _legacyDefaultQuantity,
      ...legacyMedication
    } = medication
    expect(clinicalCatalogSchema.safeParse({
      diagnoses: [],
      laboratory: [],
      medications: [legacyMedication],
      prescriptionConclusionSupported: false,
    }).success).toBe(true)
    expect(prescriptionDraftContentSchema.safeParse({
      items: [{
        catalogItemId: medication.id,
        courseDays: 5,
        doseText: '75 mg',
        frequencyCode: 'BID',
        quantity: 10,
        routeCode: 'PO',
      }],
    }).success).toBe(true)
    expect(prescriptionDraftContentSchema.safeParse({
      items: [{
        catalogItemId: medication.id,
        doseText: '75 mg',
        frequencyCode: 'BID',
        quantity: 10,
        routeCode: 'PO',
      }],
    }).success).toBe(false)
  })

  it('accepts dynamic laboratory catalog IDs, including external reference IDs', () => {
    expect(laboratoryRequestStateSchema.safeParse({
      draft: {
        catalogItemId: 'lab-fever-panel',
        indicationCode: 'fever',
      },
      draftVersion: 1,
      reportingSupported: true,
      requests: [],
    }).success).toBe(true)
    expect(laboratoryRequestStateSchema.safeParse({
      draft: {
        catalogItemId: 'catalog/lab-fever-panel',
        indicationCode: 'fever',
      },
      draftVersion: 1,
      reportingSupported: true,
      requests: [],
    }).success).toBe(true)
  })

  it('requires an explicit Scenario reporting capability in the request read model', () => {
    const state = { draftVersion: 0, requests: [] }

    expect(laboratoryRequestStateSchema.safeParse(state).success).toBe(false)
    expect(laboratoryRequestStateSchema.safeParse({
      ...state,
      reportingSupported: false,
    }).success).toBe(true)
    expect(laboratoryRequestStateSchema.safeParse({
      ...state,
      reportingSupported: true,
    }).success).toBe(true)
  })

  it('validates numeric laboratory results, UCUM units, ranges, and interpretation flags', () => {
    const result = {
      code: '1988-5',
      display: 'C 反应蛋白',
      interpretation: 'high',
      observationId: 'observation-crp-1',
      referenceRange: { high: 8, low: 0, text: '0-8 mg/L' },
      unit: {
        code: 'mg/L',
        display: 'mg/L',
        system: 'http://unitsofmeasure.org',
      },
      value: 18.6,
    }
    expect(laboratoryResultSchema.safeParse(result).success).toBe(true)
    expect(laboratoryResultSchema.safeParse({ ...result, value: '18.6' }).success).toBe(false)
    expect(laboratoryResultSchema.safeParse({
      ...result,
      interpretation: 'critical',
    }).success).toBe(false)
    expect(laboratoryResultSchema.safeParse({
      ...result,
      interpretation: 'normal',
    }).success).toBe(false)
    expect(laboratoryResultSchema.safeParse({
      ...result,
      referenceRange: { high: 0, low: 8, text: 'invalid' },
    }).success).toBe(false)
    expect(laboratoryResultSchema.safeParse({
      ...result,
      unit: { ...result.unit, system: 'https://example.test/units' },
    }).success).toBe(false)
    expect(laboratoryResultSchema.safeParse({
      ...result,
      critical: true,
    }).success).toBe(true)
    expect(laboratoryResultSchema.safeParse({
      ...result,
      critical: false,
    }).success).toBe(true)
    expect(laboratoryResultSchema.safeParse({
      code: '5778-6',
      critical: false,
      display: '尿液颜色',
      interpretation: 'normal',
      observationId: 'observation-urine-color-1',
      referenceRange: { text: '淡黄色' },
      value: '淡黄色',
    }).success).toBe(false)
  })

  it('validates optional critical bounds on quantitative laboratory service definitions and result payloads', () => {
    const baseService = {
      allowedIndicationCodes: ['chest-pain'],
      componentServiceIds: [],
      doctorOrderable: true,
      executingDepartmentId: 'department-laboratory',
      id: 'hospital-service:wst-886:2026:1400605A',
      localCode: 'CM-LAB-1400605A',
      nameZh: '钾测定',
      priceFen: 0,
      referenceConcept: {
        code: '1400605A',
        display: '钾测定',
        id: 'wst-886:2026:1400605A',
        sourceLocator: 'laboratory-cn:test:1400605A',
        system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026',
        version: '2026',
      },
      referenceReleaseId: 'release-1',
      reportDefinition: {
        conclusionTemplate: '{name}检验完成。',
        results: [{
          adultReferenceRules: [{
            high: 5.3,
            low: 3.5,
            notes: '',
            referenceKind: 'range',
            sex: 'all',
            simulationHigh: 5.3,
            simulationLow: 3.5,
            sourceLocation: 'WS/T 404.3-2012 表1',
            sourceStandard: 'WS/T 404.3-2012',
            sourceType: 'national-standard',
            sourceVersion: '2012',
          }],
          alternateCodings: [{
            code: '2823-3',
            system: 'http://loinc.org',
            version: '2.81',
          }],
          criticalMaximum: 6.2,
          criticalMinimum: 2.8,
          healthyStrategy: 'uniform',
          precision: 2,
          referenceConcept: {
            code: '1400605A',
            display: '钾测定',
            id: 'wst-886:2026:1400605A',
            sourceLocator: 'laboratory-cn:test:1400605A',
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026',
            version: '2026',
          },
          referenceRange: {
            high: 5.3,
            low: 3.5,
            text: '3.50-5.30 mmol/L',
          },
          unit: {
            code: 'mmol/L',
            display: 'mmol/L',
            system: 'http://unitsofmeasure.org',
          },
          valueType: 'quantity',
        }],
      },
      serviceKind: 'laboratory',
      specimen: {
        code: '血清、血浆',
        display: '血清、血浆',
      },
      tatMinutes: 30,
      version: 1,
    }
    expect(laboratoryServiceSnapshotSchema.safeParse(baseService).success).toBe(true)

    const withInvertedCritical = structuredClone(baseService)
    withInvertedCritical.reportDefinition.results[0]!.criticalMinimum = 6.5
    withInvertedCritical.reportDefinition.results[0]!.criticalMaximum = 6.2
    expect(laboratoryServiceSnapshotSchema.safeParse(withInvertedCritical).success).toBe(false)

    const withCriticalMinAboveLow = structuredClone(baseService)
    withCriticalMinAboveLow.reportDefinition.results[0]!.criticalMinimum = 3.8
    expect(laboratoryServiceSnapshotSchema.safeParse(withCriticalMinAboveLow).success).toBe(false)

    const withCriticalMaxBelowHigh = structuredClone(baseService)
    withCriticalMaxBelowHigh.reportDefinition.results[0]!.criticalMaximum = 5.0
    expect(laboratoryServiceSnapshotSchema.safeParse(withCriticalMaxBelowHigh).success).toBe(false)

    const qualitativeWithCritical = {
      ...baseService,
      reportDefinition: {
        conclusionTemplate: '{name}检验完成。',
        results: [{
          allowedValues: ['阴性', '阳性'],
          alternateCodings: [],
          criticalMaximum: 1,
          referenceConcept: baseService.referenceConcept,
          referenceRange: { text: '阴性' },
          valueType: 'string',
        }],
      },
    }
    expect(laboratoryServiceSnapshotSchema.safeParse(qualitativeWithCritical).success).toBe(false)

    const { report, request } = completedCaseLaboratoryRequestFixture()
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      report: {
        ...report,
        results: [{ ...report.results[0]!, critical: true }],
      },
    }).success).toBe(true)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      report: {
        ...report,
        results: [{
          code: '5778-6',
          critical: true,
          display: '尿液颜色',
          interpretation: 'normal',
          observationId: 'obs-1',
          referenceRange: { text: '淡黄色' },
          value: '淡黄色',
        }],
      },
    }).success).toBe(false)

    expect(investigationResultContentSchema.safeParse({
      conclusion: '血钾危急值升高。',
      results: [{
        code: '1400605A',
        critical: true,
        display: '钾测定',
        interpretation: 'high',
        referenceRange: { high: 5.3, low: 3.5, text: '3.50-5.30 mmol/L' },
        source: 'case-truth-exact',
        unit: { code: 'mmol/L', display: 'mmol/L', system: 'http://unitsofmeasure.org' },
        value: 6.6,
      }],
    }).success).toBe(true)
    expect(investigationResultContentSchema.safeParse({
      conclusion: '定性结果。',
      results: [{
        code: '5778-6',
        critical: false,
        display: '尿液颜色',
        interpretation: 'normal',
        referenceRange: { text: '淡黄色' },
        value: '淡黄色',
      }],
    }).success).toBe(false)
  })

  it('keeps formal request status and report presence consistent', () => {
    const result = laboratoryResultSchema.parse({
      code: '1988-5',
      display: 'C 反应蛋白',
      interpretation: 'high',
      observationId: 'observation-crp-1',
      referenceRange: { high: 8, low: 0, text: '0-8 mg/L' },
      unit: {
        code: 'mg/L',
        display: 'mg/L',
        system: 'http://unitsofmeasure.org',
      },
      value: 18.6,
    })
    const report = {
      conclusion: 'C 反应蛋白升高。',
      diagnosticReportId: 'diagnostic-report-crp-1',
      diagnosticReportVersion: '1',
      issuedAt: '2026-08-24T09:00:00+08:00',
      revisionNumber: 1,
      results: [result],
      specimenId: 'specimen-crp-1',
      status: 'final',
    }
    const request = {
      catalogItemId: 'lab-crp',
      id: 'laboratory-request-crp-1',
      indicationCode: 'fever',
      previousReports: [],
      serviceRequestId: 'service-request-crp-1',
      serviceRequestVersion: '2',
      taskId: 'task-crp-1',
      taskVersion: '4',
      version: 4,
    }
    expect(laboratoryRequestSchema.safeParse({ ...request, status: 'reported' }).success).toBe(false)
    expect(laboratoryRequestSchema.safeParse({
      ...request,
      report,
      status: 'in-progress',
    }).success).toBe(false)
    expect(laboratoryRequestSchema.safeParse({ ...request, report, status: 'reported' }).success).toBe(true)
    expect(laboratoryRequestSchema.safeParse({
      ...request,
      report: { ...report, revisionOfDiagnosticReportId: 'diagnostic-report-crp-0' },
      status: 'reported',
    }).success).toBe(false)
    expect(laboratoryRequestSchema.safeParse({
      ...request,
      report: { ...report, revisionReason: '复核仪器原始数据。' },
      status: 'reported',
    }).success).toBe(false)
    expect(laboratoryRequestSchema.safeParse({
      ...request,
      report,
      status: 'acknowledged',
    }).success).toBe(false)
    expect(laboratoryRequestSchema.safeParse({
      ...request,
      report: {
        ...report,
        acknowledgement: {
          acknowledgedAt: '2026-08-24T09:05:00+08:00',
          acknowledgedBy: 'practitioner-outpatient-doctor',
          id: 'acknowledgement-crp-1',
        },
      },
      status: 'acknowledged',
    }).success).toBe(true)
  })

  it('rejects inconsistent completed-case laboratory report revisions', () => {
    const { report, request } = completedCaseLaboratoryRequestFixture()

    expect(completedCaseLaboratoryRequestSchema.safeParse(request).success).toBe(true)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      report: {
        ...report,
        revisionOfDiagnosticReportId: 'diagnostic-report-crp-0',
      },
    }).success).toBe(false)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      report: {
        ...report,
        revisionNumber: 2,
        revisionOfDiagnosticReportId: 'diagnostic-report-crp-0',
        revisionReason: '复核仪器原始数据。',
      },
    }).success).toBe(true)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      report: {
        ...report,
        revisionNumber: 2,
        revisionOfDiagnosticReportId: 'diagnostic-report-crp-0',
      },
    }).success).toBe(false)
  })

  it('rejects unpaired completed-case laboratory task references', () => {
    const { request } = completedCaseLaboratoryRequestFixture()

    expect(completedCaseLaboratoryRequestSchema.safeParse(request).success).toBe(true)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      taskVersion: undefined,
    }).success).toBe(false)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      taskId: undefined,
    }).success).toBe(false)
  })

  it('rejects completed-case laboratory reports that contradict request status', () => {
    const { report, request } = completedCaseLaboratoryRequestFixture()

    expect(completedCaseLaboratoryRequestSchema.safeParse(request).success).toBe(true)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      status: 'issued',
    }).success).toBe(false)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      status: 'acknowledged',
    }).success).toBe(false)
    expect(completedCaseLaboratoryRequestSchema.safeParse({
      ...request,
      report: {
        ...report,
        acknowledgement: {
          acknowledgedAt: '2026-08-24T09:05:00+08:00',
          acknowledgedBy: 'practitioner-outpatient-doctor',
          id: 'acknowledgement-crp-1',
        },
      },
    }).success).toBe(false)
  })

  it('defaults missing completed-case correction capabilities to unavailable', () => {
    const document = {
      bundleId: 'bundle-legacy-1',
      compositionId: 'composition-legacy-1',
      compositionVersion: '1',
      content: {
        assessment: '甲型流感，生命体征稳定。',
        plan: '口服抗病毒药物，对症处理。',
      },
      documentId: 'document-legacy-1',
      provenanceId: 'provenance-legacy-1',
      revisionNumber: 1,
      signedAt: '2026-08-24T08:20:00+08:00',
    }
    const { request } = completedCaseLaboratoryRequestFixture()

    expect(completedCaseClinicalDocumentSchema.parse(document).correctionSupported).toBe(false)
    expect(completedCaseClinicalDocumentSchema.parse({
      ...document,
      correctionSupported: true,
    }).correctionSupported).toBe(true)
    expect(completedCaseLaboratoryRequestSchema.parse(request).correctionSupported).toBe(false)
    expect(completedCaseLaboratoryRequestSchema.parse({
      ...request,
      correctionSupported: true,
    }).correctionSupported).toBe(true)
  })

  it('defines actorKind and 7 system roles strictly separate from human RoleCode', () => {
    expect(actorKindSchema.options).toEqual(['human', 'agent', 'system'])
    expect(systemRoleCodeSchema.options).toEqual([
      'system-background',
      'lis-system',
      'ris-system',
      'pathology-system',
      'previsit-intake-system',
      'followup-care-system',
      'patient-channel-system',
    ])
    const humanRoles = new Set<string>(roleCodeSchema.options)
    expect(humanRoles.has('followup-nurse')).toBe(true)
    expect(roleCodeSchema.parse('followup-nurse')).toBe('followup-nurse')
    expect(systemRoleCodeSchema.safeParse('followup-nurse').success).toBe(false)
    for (const systemRole of systemRoleCodeSchema.options) {
      expect(humanRoles.has(systemRole), systemRole).toBe(false)
      expect(roleCodeSchema.safeParse(systemRole).success, systemRole).toBe(false)
      expect(systemRoleCodeSchema.parse(systemRole)).toBe(systemRole)
    }
    for (const humanRole of roleCodeSchema.options) {
      expect(systemRoleCodeSchema.safeParse(humanRole).success, humanRole).toBe(false)
    }
    const baseSession = {
      actor: {
        actorId: 'actor-administrator',
        epoch: 'epoch-1',
        roleCode: 'administrator' as const,
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [],
      user: {
        email: 'admin@example.com',
        id: 'user-admin',
        name: '管理员',
      },
    }
    expect(sessionContextSchema.parse({
      ...baseSession,
      actor: { ...baseSession.actor, roleCode: 'followup-nurse' as const },
    }).actor.roleCode).toBe('followup-nurse')
    expect(sessionContextSchema.parse(baseSession).actor.actorKind).toBeUndefined()
    expect(sessionContextSchema.parse({
      ...baseSession,
      actor: { ...baseSession.actor, actorKind: 'human' as const },
    }).actor.actorKind).toBe('human')
    expect(sessionContextSchema.parse({
      ...baseSession,
      actor: { ...baseSession.actor, actorKind: 'agent' as const },
    }).actor.actorKind).toBe('agent')
    expect(sessionContextSchema.safeParse({
      ...baseSession,
      actor: { ...baseSession.actor, actorKind: 'system' },
    }).success).toBe(false)
    expect(worldModeSchema.options).toEqual(['sandbox', 'live'])
    expect(sessionContextSchema.parse({
      ...baseSession,
      worldMode: 'sandbox' as const,
    }).worldMode).toBe('sandbox')
    expect(sessionContextSchema.parse({
      ...baseSession,
      worldMode: 'live' as const,
    }).worldMode).toBe('live')
    expect(sessionContextSchema.safeParse({
      ...baseSession,
      worldMode: 'staging',
    }).success).toBe(false)
    expect(sessionContextResponseSchema.safeParse(baseSession).success).toBe(false)
    expect(sessionContextResponseSchema.parse({
      ...baseSession,
      worldMode: 'sandbox' as const,
    }).worldMode).toBe('sandbox')
    expect(sessionContextResponseSchema.parse({
      ...baseSession,
      worldMode: 'live' as const,
    }).worldMode).toBe('live')
    expect(sessionContextResponseSchema.safeParse({
      ...baseSession,
      worldMode: 'staging',
    }).success).toBe(false)
  })

  it('defines the request-level practitioner role header and error code contract', () => {
    expect(PRACTITIONER_ROLE_HEADER).toBe('X-ClinMesh-Practitioner-Role')
    expect(PRACTITIONER_ROLE_REQUIRED_ERROR_CODE).toBe('PRACTITIONER_ROLE_REQUIRED')
    expect(PRACTITIONER_ROLE_ERROR_CODES).toEqual([
      'PRACTITIONER_ROLE_REQUIRED',
      'ROLE_NOT_ALLOWED',
    ])
    expect(practitionerRoleErrorCodeSchema.parse('PRACTITIONER_ROLE_REQUIRED')).toBe('PRACTITIONER_ROLE_REQUIRED')
    expect(practitionerRoleErrorCodeSchema.parse('ROLE_NOT_ALLOWED')).toBe('ROLE_NOT_ALLOWED')
    expect(practitionerRoleErrorCodeSchema.safeParse('OTHER_ERROR').success).toBe(false)
  })
})
