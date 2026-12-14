import { describe, expect, it } from 'vitest'
import { compactHisOperationOutput } from '../src/modules/agent-runtime/application/agent-his-tools.ts'

describe('agent-his-tools compactHisOperationOutput', () => {
  it('retains outpatientPackage, unit, priceFen, and all 22+ medications in catalog.clinical.read', () => {
    const rawMedications = Array.from({ length: 24 }, (_, idx) => ({
      id: `medication-synth-${idx + 1}`,
      nameZh: `合成药品${idx + 1}`,
      strength: '75 mg',
      packageDescription: '14片/盒',
      unit: '盒',
      baseUnit: '片',
      outpatientPackage: { unit: '盒', packSize: 14, priceFen: 1400 },
      priceFen: 1400,
      defaultCourseDays: 14,
      defaultQuantity: 1,
      allowedDoseTexts: ['75 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedRouteCodes: ['PO'],
      packageInsert: { disclaimer: '合成教学参考，非真实上市产品法定说明书' },
    }))
    const compacted = compactHisOperationOutput('catalog.clinical.read', {
      diagnoses: [{ id: 'diag-1', code: 'I25.1', nameZh: '冠状动脉粥样硬化性心脏病' }],
      medications: rawMedications,
    }) as { diagnoses: unknown[]; medications: Array<Record<string, unknown>> }

    expect(compacted.medications).toHaveLength(24)
    expect(compacted.medications[23]).toEqual({
      id: 'medication-synth-24',
      nameZh: '合成药品24',
      strength: '75 mg',
      packageDescription: '14片/盒',
      unit: '盒',
      outpatientPackage: { unit: '盒', packSize: 14, priceFen: 1400 },
      priceFen: 1400,
      defaultCourseDays: 14,
      defaultQuantity: 1,
      allowedDoseTexts: ['75 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedRouteCodes: ['PO'],
    })
  })

  it('projects real reference medication fields in reference.medications.search', () => {
    const compacted = compactHisOperationOutput('reference.medications.search', {
      total: 1,
      items: [{
        id: 'nhsa-med-1',
        genericName: '阿司匹林肠溶片',
        brandName: '拜阿司匹灵',
        dosageForm: '片剂',
        strength: '100mg',
        packageDescription: '铝塑包装；30片/盒',
        manufacturer: '示例药企',
        defaultRouteCode: 'PO',
        allowedRouteCodes: ['PO'],
      }],
    }) as { total: number; items: Array<Record<string, unknown>> }

    expect(compacted).toEqual({
      total: 1,
      items: [{
        id: 'nhsa-med-1',
        genericName: '阿司匹林肠溶片',
        brandName: '拜阿司匹灵',
        dosageForm: '片剂',
        strength: '100mg',
        packageDescription: '铝塑包装；30片/盒',
        manufacturer: '示例药企',
        defaultRouteCode: 'PO',
        allowedRouteCodes: ['PO'],
      }],
    })
  })

  it('retains report IDs, versions, acknowledgement flags, and consultation turn IDs in doctor.case.get', () => {
    const compacted = compactHisOperationOutput('doctor.case.get', {
      caseId: 'case-1',
      status: 'first-visit',
      taskId: 'task-1',
      taskVersion: '2',
      encounter: { id: 'enc-1', status: 'in-progress', versionId: '4' },
      consultation: {
        version: 2,
        turns: [{
          id: 'turn-uuid-1',
          kind: 'text',
          sequence: 1,
          speaker: 'patient',
          messageText: '快走时胸口发闷三周。',
        }],
      },
      clinicalDocument: {
        signed: [{
          compositionId: 'comp-1',
          compositionVersion: '2',
          revisionNumber: 1,
          content: { chiefComplaint: '胸闷' },
        }],
      },
      examinationRequests: {
        draftVersion: 1,
        requests: [{
          id: 'exam-req-1',
          version: 2,
          serviceRequestId: 'sr-exam-1',
          status: 'reported',
          service: { id: 'examination-ecg-12-lead', name: '常规十二导联心电图', modality: 'ECG' },
          report: {
            diagnosticReportId: 'dr-exam-1',
            diagnosticReportVersion: '1',
            findings: 'V2-V5 ST段压低',
            impression: '前壁心肌缺血',
          },
        }],
      },
      imagingRequests: {
        draftVersion: 0,
        requests: [{
          id: 'img-req-1',
          version: 3,
          serviceRequestId: 'sr-img-1',
          status: 'acknowledged',
          service: { id: 'imaging-cxr', name: '胸部正侧位 DR', modality: 'CR' },
          report: {
            diagnosticReportId: 'dr-img-1',
            diagnosticReportVersion: '2',
            acknowledgement: { acknowledgedAt: '2026-08-24T09:10:00+08:00' },
          },
        }],
      },
      pathologyRequests: {
        draftVersion: 0,
        requests: [{
          id: 'path-req-1',
          version: 1,
          serviceRequestId: 'sr-path-1',
          status: 'reported',
          service: { id: 'pathology-he', name: '组织病理会诊' },
          report: {
            diagnosticReportId: 'dr-path-1',
            diagnosticReportVersion: '1',
          },
        }],
      },
      laboratoryRequests: {
        draftVersion: 1,
        requests: [{
          id: 'lab-req-1',
          version: 2,
          serviceRequestId: 'sr-lab-1',
          catalogItemId: 'lab-ctni',
          status: 'reported',
          laboratoryService: { nameZh: '高敏心肌肌钙蛋白I测定' },
          report: {
            diagnosticReportId: 'dr-lab-1',
            diagnosticReportVersion: '1',
            conclusion: '显著升高',
            results: [],
          },
        }],
      },
    }) as Record<string, unknown>

    const consultation = compacted.consultation as { latestTurns: Array<Record<string, unknown>> }
    expect(consultation.latestTurns[0]).toMatchObject({
      turnId: 'turn-uuid-1',
      sequence: 1,
      speaker: 'patient',
    })

    const doc = compacted.clinicalDocument as { latestSigned: Record<string, unknown> }
    expect(doc.latestSigned).toMatchObject({
      compositionId: 'comp-1',
      compositionVersion: '2',
      revisionNumber: 1,
    })

    const exams = compacted.examinationRequests as Array<Record<string, unknown>>
    expect(exams[0]).toMatchObject({
      id: 'exam-req-1',
      requestId: 'exam-req-1',
      requestVersion: 2,
      serviceRequestId: 'sr-exam-1',
      serviceName: '常规十二导联心电图',
      status: 'reported',
      reportId: 'dr-exam-1',
      diagnosticReportId: 'dr-exam-1',
      diagnosticReportVersion: '1',
      acknowledged: false,
    })

    const imgs = compacted.imagingRequests as Array<Record<string, unknown>>
    expect(imgs[0]).toMatchObject({
      requestId: 'img-req-1',
      requestVersion: 3,
      serviceRequestId: 'sr-img-1',
      diagnosticReportId: 'dr-img-1',
      diagnosticReportVersion: '2',
      acknowledged: true,
    })

    const paths = compacted.pathologyRequests as Array<Record<string, unknown>>
    expect(paths[0]).toMatchObject({
      requestId: 'path-req-1',
      requestVersion: 1,
      serviceRequestId: 'sr-path-1',
      diagnosticReportId: 'dr-path-1',
      diagnosticReportVersion: '1',
      acknowledged: false,
    })

    const labs = compacted.laboratoryReports as Array<Record<string, unknown>>
    expect(labs[0]).toMatchObject({
      requestId: 'lab-req-1',
      requestVersion: 2,
      serviceRequestId: 'sr-lab-1',
      serviceName: '高敏心肌肌钙蛋白I测定',
      reportId: 'dr-lab-1',
      diagnosticReportId: 'dr-lab-1',
      diagnosticReportVersion: '1',
      acknowledged: false,
    })
  })

  it('structurally compacts large fhir.resource.search Bundles without dropping trailing entries', () => {
    const entries = [
      ...Array.from({ length: 14 }, (_, idx) => ({
        fullUrl: `http://localhost/fhir/R5/DiagnosticReport/dr-lab-${idx + 1}`,
        resource: {
          resourceType: 'DiagnosticReport',
          id: `dr-lab-${idx + 1}`,
          meta: { versionId: '1', lastUpdated: '2026-12-14T05:41:57.235Z' },
          status: 'final',
          code: { coding: [{ code: `LAB-${idx + 1}`, display: `常规检验项目${idx + 1}` }] },
          subject: { reference: 'Patient/p-1' },
          encounter: { reference: 'Encounter/enc-1' },
          conclusion: '详细检验说明文本'.repeat(40),
        },
      })),
      {
        fullUrl: 'http://localhost/fhir/R5/DiagnosticReport/dr-ecg-tail',
        resource: {
          resourceType: 'DiagnosticReport',
          id: 'dr-ecg-tail',
          meta: { versionId: '2', lastUpdated: '2026-12-14T05:42:01.000Z' },
          status: 'final',
          code: { coding: [{ code: 'ECG-12', display: '常规十二导联心电图' }], text: '常规十二导联心电图报告' },
          subject: { reference: 'Patient/p-1' },
          encounter: { reference: 'Encounter/enc-1' },
          basedOn: [{ reference: 'ServiceRequest/sr-ecg-tail' }],
          conclusion: '前壁导联 ST 段压低',
        },
      },
    ]
    const rawBundle = { resourceType: 'Bundle', type: 'searchset', total: entries.length, entry: entries }
    expect(JSON.stringify(rawBundle).length).toBeGreaterThan(6_500)

    const compacted = compactHisOperationOutput('fhir.resource.search', rawBundle) as {
      _truncated?: boolean
      resourceType?: string
      total?: number
      entry?: Array<{ resource: { id: string; meta?: { versionId?: string } } }>
    }

    expect(compacted._truncated).toBeUndefined()
    expect(compacted.resourceType).toBe('Bundle')
    expect(compacted.total).toBe(15)
    expect(compacted.entry).toHaveLength(15)
    expect(compacted.entry?.find(e => e.resource.id === 'dr-ecg-tail')?.resource.meta?.versionId).toBe('2')
  })
})
