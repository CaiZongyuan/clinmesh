import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  CLINICAL_FACT_SUBJECT_KINDS,
  clinicalFactSubjectKindSchema,
  patientClinicalFactLedgerQuerySchema,
} from '../src/clinical-fact-ledger.ts'
import {
  CLINICAL_FINDING_LINK_DECISIONS,
  CLINICAL_FINDING_LINK_STATUSES,
  DEFAULT_EXTERNAL_REPORT_LIST_LIMIT,
  EXTERNAL_REPORT_INGESTION_CHANNELS,
  EXTERNAL_REPORT_RECEIPT_STATUSES,
  MAX_EXTERNAL_REPORT_LIST_LIMIT,
  clinicalFindingLinkSchema,
  externalReportDocumentAttachmentSchema,
  externalReportReceiptSchema,
  ingestExternalReportInputSchema,
  ingestExternalReportResponseSchema,
  listClinicalFindingLinksInputSchema,
  listClinicalFindingLinksResponseSchema,
  listExternalReportReceiptsQuerySchema,
  listExternalReportReceiptsResponseSchema,
  recordClinicalFindingLinkInputSchema,
  recordClinicalFindingLinkResponseSchema,
  revokeClinicalFindingLinkInputSchema,
  revokeClinicalFindingLinkResponseSchema,
} from '../src/external-reports.ts'
import {
  fhirCapabilityRegistry,
  getFhirResourceCapability,
  isSupportedFhirResourceType,
  isSupportedFhirSearchParameter,
  supportedFhirResourceTypes,
} from '../src/fhir.ts'
import { getHisOperation } from '../src/his-operations.ts'

describe('W2-12 external reports, clinical finding link, patient fact ledger, and DocumentReference contracts', () => {
  it('registers DocumentReference in FHIR R5 registry without prematurely registering unimplemented R5 resources', () => {
    expect(supportedFhirResourceTypes).toContain('DocumentReference')
    expect(isSupportedFhirResourceType('DocumentReference')).toBe(true)

    const capability = getFhirResourceCapability('DocumentReference')
    expect(capability).toBeDefined()
    expect(capability?.ownerKind).toBe('fhir-native')
    expect(isSupportedFhirSearchParameter('DocumentReference', 'patient')).toBe(true)
    expect(isSupportedFhirSearchParameter('DocumentReference', 'encounter')).toBe(true)

    const provenanceCapability = getFhirResourceCapability('Provenance')
    const targetParam = provenanceCapability?.searchParameters.find(param => param.name === 'target')
    expect(targetParam?.target).toContain('DocumentReference')

    // Unimplemented future-wave resources must NOT be prematurely registered
    for (const forbidden of ['BodyStructure', 'QuestionnaireResponse', 'RequestOrchestration']) {
      expect(supportedFhirResourceTypes).not.toContain(forbidden)
      expect(isSupportedFhirResourceType(forbidden)).toBe(false)
      expect(fhirCapabilityRegistry.resources.some(item => item.type === forbidden)).toBe(false)
    }
  })

  it('expands ClinicalFactSubjectKind to the 5 unified subject kinds', () => {
    expect(CLINICAL_FACT_SUBJECT_KINDS).toEqual([
      'outpatient',
      'inpatient',
      'patient',
      'care-plan',
      'diagnostic-closure',
    ])
    for (const kind of CLINICAL_FACT_SUBJECT_KINDS) {
      expect(clinicalFactSubjectKindSchema.parse(kind)).toBe(kind)
    }
    expect(() => clinicalFactSubjectKindSchema.parse('unknown-subject')).toThrow()

    expect(patientClinicalFactLedgerQuerySchema.parse({
      patientId: 'patient-1',
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-1',
      includeSuperseded: true,
    })).toEqual({
      patientId: 'patient-1',
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-1',
      includeSuperseded: true,
    })
  })

  it('validates external report ingestion & receipt contracts strictly and produces JSON Schema cleanly', () => {
    expect(EXTERNAL_REPORT_INGESTION_CHANNELS).toEqual([
      'diagnostic-report-feed',
      'external-evidence-source',
    ])
    expect(EXTERNAL_REPORT_RECEIPT_STATUSES).toEqual([
      'registered',
      'partial',
      'preliminary',
      'modified',
      'final',
      'amended',
      'corrected',
      'appended',
      'entered-in-error',
    ])
    expect(EXTERNAL_REPORT_RECEIPT_STATUSES).not.toContain('cancelled')
    expect(EXTERNAL_REPORT_RECEIPT_STATUSES).not.toContain('unknown')

    const parsedInput = ingestExternalReportInputSchema.parse({
      ingestionChannel: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-01',
      fillerReportNo: 'LIS-2026-0001',
      patientId: 'patient-1',
      category: 'laboratory',
      reportStatus: 'final',
      sourceRevision: 'v1',
      issuedAt: '2026-08-24T10:00:00+08:00',
      conclusionText: '高敏肌钙蛋白升高',
      observations: [{
        codeSystem: 'http://loinc.org',
        code: '89579-7',
        display: '高敏肌钙蛋白I',
        valueQuantity: { value: 45.2, unit: 'ng/L' },
        status: 'final',
      }],
    })
    expect(parsedInput.fillerReportNo).toBe('LIS-2026-0001')

    // Missing all patient identifiers must fail
    expect(() => ingestExternalReportInputSchema.parse({
      ingestionChannel: 'diagnostic-report-feed',
      sourceSystem: 'hospital-lis-01',
      fillerReportNo: 'LIS-2026-0001',
      category: 'laboratory',
      reportStatus: 'final',
      observations: [],
    })).toThrow()

    // JSON Schema generation for CLI / OpenAPI / Agent Tools
    for (const schema of [
      ingestExternalReportInputSchema,
      ingestExternalReportResponseSchema,
      externalReportReceiptSchema,
      listExternalReportReceiptsQuerySchema,
      listExternalReportReceiptsResponseSchema,
      clinicalFindingLinkSchema,
      listClinicalFindingLinksInputSchema,
      listClinicalFindingLinksResponseSchema,
      recordClinicalFindingLinkInputSchema,
      recordClinicalFindingLinkResponseSchema,
      revokeClinicalFindingLinkInputSchema,
      revokeClinicalFindingLinkResponseSchema,
    ]) {
      expect(() => z.toJSONSchema(schema)).not.toThrow()
    }

    // Safe attachment URL protocol whitelist (https:, urn:) and dangerous scheme rejection
    for (const allowedUrl of [
      'https://pacs.hospital.local/reports/ct-001.pdf',
      'urn:uuid:12345678-1234-1234-1234-1234567890ab',
      'urn:clinmesh:attachment:sha256:abc123',
    ]) {
      expect(externalReportDocumentAttachmentSchema.parse({
        title: '外院报告.pdf',
        contentType: 'application/pdf',
        url: allowedUrl,
      }).url).toBe(allowedUrl)
    }
    for (const forbiddenUrl of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'http://insecure.hospital.local/report.pdf',
      'not-a-valid-uri',
    ]) {
      expect(() => externalReportDocumentAttachmentSchema.parse({
        title: '恶意链接.pdf',
        contentType: 'application/pdf',
        url: forbiddenUrl,
      }), forbiddenUrl).toThrow()
    }

    // Pagination bounds on listExternalReportReceiptsQuerySchema and listClinicalFindingLinksInputSchema
    expect(DEFAULT_EXTERNAL_REPORT_LIST_LIMIT).toBe(50)
    expect(MAX_EXTERNAL_REPORT_LIST_LIMIT).toBe(100)
    expect(listExternalReportReceiptsQuerySchema.parse({ limit: 100, offset: 0 })).toEqual({ limit: 100, offset: 0 })
    expect(() => listExternalReportReceiptsQuerySchema.parse({ limit: 0 })).toThrow()
    expect(() => listExternalReportReceiptsQuerySchema.parse({ limit: 101 })).toThrow()
    expect(() => listExternalReportReceiptsQuerySchema.parse({ offset: -1 })).toThrow()
    expect(listClinicalFindingLinksInputSchema.parse({ patientId: 'pat-1', limit: 25, offset: 5 })).toEqual({
      patientId: 'pat-1',
      limit: 25,
      offset: 5,
    })
    expect(() => listClinicalFindingLinksInputSchema.parse({ patientId: 'pat-1', limit: 101 })).toThrow()
    expect(() => listClinicalFindingLinksInputSchema.parse({ patientId: 'pat-1', offset: -1 })).toThrow()
  })

  it('validates clinical finding link contracts including distinct observation IDs and source ref prefixes', () => {
    expect(CLINICAL_FINDING_LINK_DECISIONS).toEqual(['confirmed-same', 'distinct'])
    expect(CLINICAL_FINDING_LINK_STATUSES).toEqual(['active', 'superseded', 'revoked'])

    const validRecord = recordClinicalFindingLinkInputSchema.parse({
      patientId: 'patient-1',
      bodySiteConceptCode: 'lung-rul',
      earlierObservationId: 'obs-1',
      laterObservationId: 'obs-2',
      earlierSourceRef: 'DiagnosticReport/dr-1',
      laterSourceRef: 'DocumentReference/doc-2',
      decision: 'confirmed-same',
      note: '两次CT平扫右肺上叶同一实性结节',
    })
    expect(validRecord.decision).toBe('confirmed-same')

    // Same observation ID must fail
    expect(() => recordClinicalFindingLinkInputSchema.parse({
      ...validRecord,
      laterObservationId: 'obs-1',
    })).toThrow()

    // Invalid source ref type must fail
    expect(() => recordClinicalFindingLinkInputSchema.parse({
      ...validRecord,
      earlierSourceRef: 'Observation/obs-1',
    })).toThrow()
  })

  it('registers all W2-12 operations in hisOperationCatalog with expected risk, identities, roles, and ownerModule', () => {
    const ingestOp = getHisOperation('evidence.external-report.ingest')
    expect(ingestOp).toMatchObject({
      mode: 'command',
      risk: 'write',
      identities: ['human', 'system'],
      ownerModule: 'clinical-evidence',
      worlds: ['sandbox', 'live'],
      http: { method: 'POST', path: '/api/his/v1/evidence/external-reports/ingest' },
    })

    const listReceiptsOp = getHisOperation('evidence.external-report.list')
    expect(listReceiptsOp).toMatchObject({
      mode: 'query',
      risk: 'read',
      identities: ['agent', 'human'],
      ownerModule: 'clinical-evidence',
      http: { method: 'GET', path: '/api/his/v1/evidence/external-reports' },
    })

    const patientLedgerOp = getHisOperation('evidence.patient.clinical-fact-ledger.read')
    expect(patientLedgerOp).toMatchObject({
      mode: 'query',
      risk: 'read',
      identities: ['agent', 'human'],
      ownerModule: 'clinical-evidence',
      http: { method: 'GET', path: '/api/his/v1/patients/:patientId/clinical-fact-ledger' },
    })

    const listLinksOp = getHisOperation('evidence.finding-link.list')
    expect(listLinksOp).toMatchObject({
      mode: 'query',
      risk: 'read',
      identities: ['agent', 'human'],
      ownerModule: 'clinical-evidence',
      http: { method: 'GET', path: '/api/his/v1/patients/:patientId/finding-links' },
    })

    const recordLinkOp = getHisOperation('evidence.finding-link.record')
    expect(recordLinkOp).toMatchObject({
      mode: 'command',
      risk: 'high-risk-write',
      identities: ['human'],
      roles: ['outpatient-doctor', 'inpatient-doctor'],
      ownerModule: 'clinical-evidence',
      http: { method: 'POST', path: '/api/his/v1/patients/:patientId/finding-links' },
    })

    const revokeLinkOp = getHisOperation('evidence.finding-link.revoke')
    expect(revokeLinkOp).toMatchObject({
      mode: 'command',
      risk: 'high-risk-write',
      identities: ['human'],
      roles: ['outpatient-doctor', 'inpatient-doctor'],
      ownerModule: 'clinical-evidence',
      http: { method: 'POST', path: '/api/his/v1/patients/:patientId/finding-links/:linkId/revoke' },
    })
  })
})
