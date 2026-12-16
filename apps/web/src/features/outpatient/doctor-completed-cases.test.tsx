// @vitest-environment jsdom
import {
  clinicalCatalogSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  type SessionContext,
} from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DoctorCompletedCaseLibrary } from './doctor-completed-cases.tsx'
import { CompletedCaseTimeline } from './doctor-completed-timeline.tsx'
import { CompletedMedicationSection } from './completed-case-visual-primitives.tsx'
import { PrescriptionHistoryDialog } from './prescription-history.tsx'
import {
  buildCompletedCaseLineageGraph,
  computeCompletedCaseGovernanceMetrics,
  parseLabReferenceRangeGeometry,
  projectCompletedCaseSqlOnFhir,
} from './completed-case-governance-model.ts'

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
})

const doctorSession: SessionContext = {
  actor: {
    actorId: 'actor-outpatient-doctor',
    epoch: 'epoch-1',
    locationId: 'location-clinic',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-outpatient-doctor',
    practitionerRoleId: 'practitioner-role-outpatient-doctor',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'outpatient-doctor',
    id: 'practitioner-role-outpatient-doctor',
    locationId: 'location-clinic',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-outpatient-doctor',
    practitionerName: '合成门诊医生',
  }],
  user: {
    email: 'doctor@demo.clinmesh.local',
    id: 'user-outpatient-doctor',
    name: '合成门诊医生',
  },
}

it('matches each completed diagnosis milestone to its own revision instead of repeating the latest diagnosis', () => {
  const history = [
    { id: 'diagnosis-revision-1', revisionNumber: 1, confirmedAt: '2026-12-09T06:10:00Z', provenanceId: 'provenance-1', entries: [{ catalogItemId: 'diagnosis-1', code: 'SYN-1', display: '合成第一轮诊断', conditionId: 'condition-1', conditionVersion: '1', role: 'primary', verificationStatus: 'unconfirmed', system: 'urn:synthetic:diagnosis' }] },
    { id: 'diagnosis-revision-2', revisionNumber: 2, confirmedAt: '2026-12-09T06:20:00Z', provenanceId: 'provenance-2', entries: [{ catalogItemId: 'diagnosis-2', code: 'SYN-2', display: '合成第二轮诊断', conditionId: 'condition-2', conditionVersion: '1', role: 'primary', verificationStatus: 'provisional', system: 'urn:synthetic:diagnosis' }] },
    { id: 'diagnosis-revision-3', revisionNumber: 3, confirmedAt: '2026-12-09T06:30:00Z', provenanceId: 'provenance-3', entries: [{ catalogItemId: 'diagnosis-3', code: 'SYN-3', display: '合成第三轮诊断', conditionId: 'condition-3', conditionVersion: '1', role: 'primary', verificationStatus: 'confirmed', system: 'urn:synthetic:diagnosis' }] },
  ]
  const detail = doctorCompletedCaseDetailSchema.parse({ caseId: 'case-diagnosis-history', clinicalDocuments: [], completedAt: '2026-12-09T06:40:00Z',
    encounter: { id: 'encounter-history', status: 'completed', versionId: '4' },
    patient: { id: 'patient-history', name: '合成历史患者', identifier: 'CM-SYN-HISTORY', birthDate: '1990-01-01', gender: 'male', synthetic: true, versionId: '1' },
    diagnosis: history[2], diagnosisHistory: history, laboratoryRequests: [],
    timeline: history.map(revision => ({ kind: 'diagnosis-confirmed', occurredAt: revision.confirmedAt, reference: `DiagnosisConfirmation/${revision.id}`, relatedReferences: [] })),
  })
  render(<CompletedCaseTimeline detail={detail} catalog={undefined} locale="zh-CN" />)
  const events = within(screen.getByRole('region', { name: '诊疗时间线' })).getAllByRole('listitem')
  expect(events).toHaveLength(3)
  expect(events[0]!.textContent).toContain('合成第一轮诊断 (SYN-1) · 疑似/待查')
  expect(events[0]!.textContent).not.toContain('合成第三轮诊断')
  expect(events[1]!.textContent).toContain('合成第二轮诊断 (SYN-2) · 初步诊断')
  expect(events[2]!.textContent).toContain('合成第三轮诊断 (SYN-3) · 确诊')
})

it.each([
  ['Condition/condition-current-primary', true],
  ['Condition/condition-current-secondary', true],
  ['Condition/condition-earlier-primary', false],
  ['DiagnosisConfirmation/diagnosis-earlier', false],
] as const)('resolves a Condition diagnosis milestone only when its exact current entry matches: %s', (reference, hasDetails) => {
  const detail = doctorCompletedCaseDetailSchema.parse({
    caseId: 'case-condition-milestone', clinicalDocuments: [], completedAt: '2026-12-09T06:40:00Z',
    encounter: { id: 'encounter-condition-milestone', status: 'completed', versionId: '4' },
    patient: { id: 'patient-condition-milestone', name: '合成首期病例患者', identifier: 'CM-SYN-CONDITION', birthDate: '1990-01-01', gender: 'male', synthetic: true, versionId: '1' },
    diagnosis: {
      id: 'legacy-condition-current-primary', revisionNumber: 1, confirmedAt: '2026-12-09T06:30:00Z', provenanceId: 'provenance-condition-current',
      entries: [
        { code: 'SYN-PRIMARY', display: '合成当前主诊断', conditionId: 'condition-current-primary', conditionVersion: '1', role: 'primary', verificationStatus: 'confirmed', system: 'urn:synthetic:diagnosis' },
        { code: 'SYN-SECONDARY', display: '合成当前次诊断', conditionId: 'condition-current-secondary', conditionVersion: '1', role: 'secondary', verificationStatus: 'confirmed', system: 'urn:synthetic:diagnosis' },
      ],
    },
    diagnosisHistory: [], laboratoryRequests: [],
    timeline: [{ kind: 'diagnosis-confirmed', occurredAt: '2026-12-09T06:30:00Z', reference, relatedReferences: [] }],
  })
  render(<CompletedCaseTimeline detail={detail} catalog={undefined} locale="zh-CN" />)
  const event = within(screen.getByRole('region', { name: '诊疗时间线' })).getByRole('listitem')
  expect(event.textContent?.includes('主诊断：合成当前主诊断 (SYN-PRIMARY) · 确诊；次要诊断 1 项')).toBe(hasDetails)
  expect(event.textContent).not.toContain(reference)
})

describe('DoctorCompletedCaseLibrary prescription check elements', () => {
  it('renders prescriber name, strength & package, Chinese frequency, and unit with catalog fallback', async () => {
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'patient-completed-rx-1',
      identifier: 'CM-SYN-COMPLETED-RX-001',
      name: '合成患者完诊查对',
      synthetic: true,
      versionId: '2',
    } as const
    const catalog = clinicalCatalogSchema.parse({
      diagnoses: [],
      laboratory: [],
      medications: [{
        allowedCombinationIds: [],
        allowedCourseDays: [3, 5],
        allowedDoseTexts: ['0.2 g'],
        allowedFrequencyCodes: ['PRN'],
        allowedQuantities: [24],
        allowedRouteCodes: ['PO'],
        defaultCourseDays: 3,
        defaultDoseText: '0.2 g',
        defaultFrequencyCode: 'PRN',
        defaultQuantity: 24,
        defaultRouteCode: 'PO',
        dosageForm: '片剂',
        id: 'medication-ibuprofen',
        nameEn: 'Ibuprofen tablets',
        nameZh: '布洛芬片',
        packageDescription: '24片/盒',
        priceFen: 1500,
        strength: '0.2 g',
        unit: '片',
        version: 1,
      }],
      prescriptionConclusionSupported: true,
    })
    const list = doctorCompletedCaseListSchema.parse({
      items: [{
        caseId: 'case-completed-rx-1',
        completedAt: '2026-08-24T09:00:00+08:00',
        encounterId: 'encounter-completed-rx-1',
        encounterVersion: '6',
        patient,
      }],
      page: 1,
      pageSize: 20,
      total: 1,
    })
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-completed-rx-1',
      clinicalDocuments: [],
      completedAt: '2026-08-24T09:00:00+08:00',
      encounter: {
        id: 'encounter-completed-rx-1',
        status: 'completed',
        versionId: '6',
      },
      examinationRequests: [],
      imagingRequests: [],
      laboratoryRequests: [],
      medicationConclusion: {
        prescription: {
          authoredAt: '2026-08-24T08:35:00+08:00',
          authoredByName: '合成门诊医生',
          authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          id: 'prescription-completed-rx-1',
          items: [
            {
              catalogItemId: 'medication-oseltamivir',
              courseDays: 5,
              display: '磷酸奥司他韦胶囊',
              doseText: '75 mg',
              frequencyCode: 'BID',
              medicationRequestId: 'medication-request-snapshot-1',
              medicationRequestVersion: '2',
              packageDescription: '10粒/盒',
              quantity: 10,
              routeCode: 'PO',
              strength: '75 mg',
              unit: '粒',
            },
            {
              catalogItemId: 'medication-ibuprofen',
              courseDays: 3,
              display: '布洛芬片',
              doseText: '0.2 g',
              frequencyCode: 'PRN',
              medicationRequestId: 'medication-request-legacy-2',
              medicationRequestVersion: '1',
              quantity: 24,
              routeCode: 'PO',
            },
          ],
          number: 'RX-COMPLETED-CHECK-001',
          status: 'paid',
          version: 2,
          withdrawalSupported: false,
        },
      },
      pathologyRequests: [],
      patient,
      timeline: [{
        kind: 'encounter-completed',
        occurredAt: '2026-08-24T09:00:00+08:00',
        reference: 'Encounter/encounter-completed-rx-1',
        relatedReferences: [],
      }],
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') return Response.json(catalog)
      if (url.pathname === '/api/his/v1/doctor/completed-cases') return Response.json(list)
      if (url.pathname === '/api/his/v1/doctor/completed-cases/case-completed-rx-1') return Response.json(detail)
      throw new Error(`Unexpected completed-cases request: ${url.pathname}`)
    }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    clients.push(client)
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={client}>
        <DoctorCompletedCaseLibrary
          locale="zh-CN"
          navigation={null}
          onOpenCorrection={() => {}}
          session={doctorSession}
        />
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    expect(await screen.findByText(/开方医生 合成门诊医生/)).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '规格与包装' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '给药途径' })).toBeTruthy()

    const snapshotRow = screen.getByText('磷酸奥司他韦胶囊').closest('tr')
    expect(snapshotRow).toBeTruthy()
    expect(within(snapshotRow!).getByText('75 mg · 10粒/盒')).toBeTruthy()
    expect(within(snapshotRow!).getByText('每日两次（BID）')).toBeTruthy()
    expect(within(snapshotRow!).getByText('口服（po）')).toBeTruthy()
    expect(within(snapshotRow!).getByText('10 粒')).toBeTruthy()

    const fallbackRow = screen.getByText('布洛芬片').closest('tr')
    expect(fallbackRow).toBeTruthy()
    expect(within(fallbackRow!).getByText('0.2 g · 24片/盒')).toBeTruthy()
    expect(within(fallbackRow!).getByText('必要时（PRN）')).toBeTruthy()
    expect(within(fallbackRow!).getByText('24 片')).toBeTruthy()
  })

  it('sorts mixed UTC/offset timeline chronologically, enriches clinical details, groups consultation turns, and collapses draft deletions', async () => {
    const patient = {
      birthDate: '1968-04-12',
      gender: 'male',
      id: 'patient-timeline-1',
      identifier: 'CM-SYN-TIMELINE-001',
      name: '合成患者时间线核对',
      synthetic: true,
      versionId: '2',
    } as const
    const catalog = clinicalCatalogSchema.parse({
      diagnoses: [],
      laboratory: [],
      medications: [],
      prescriptionConclusionSupported: true,
    })
    const list = doctorCompletedCaseListSchema.parse({
      items: [{
        caseId: 'case-timeline-1',
        completedAt: '2026-12-09T06:40:00.000Z',
        encounterId: 'encounter-timeline-1',
        encounterVersion: '8',
        patient,
      }],
      page: 1,
      pageSize: 20,
      total: 1,
    })
    const baseDocContent = {
      allergyHistory: '否认药物过敏史。',
      assessment: '急性冠脉综合征待查。',
      auxiliaryExamination: '待完善检查。',
      chiefComplaint: '间断胸骨后闷痛 6 小时。',
      disposition: '急查心电图及心肌标志物。',
      familyHistory: '无特殊。',
      followUp: '回报后复核。',
      historyOfPresentIllness: '今天凌晨起胸骨后发闷发紧。',
      menstrualHistory: '',
      obstetricHistory: '',
      physicalExamination: 'BP 148/90 mmHg，HR 96 次/分。',
      priorMedicalHistory: '高血压 8 年。',
    }
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-timeline-1',
      clinicalDocuments: [
        {
          bundleId: 'bundle-tl-1',
          compositionId: 'composition-tl-1',
          compositionVersion: '1',
          content: baseDocContent,
          correctionSupported: true,
          documentId: 'doc-tl-1',
          provenanceId: 'prov-tl-1',
          revisionNumber: 1,
          signedAt: '2026-12-09T06:33:00.000Z',
        },
        {
          bundleId: 'bundle-tl-2',
          compositionId: 'composition-tl-2',
          compositionVersion: '1',
          content: { ...baseDocContent, assessment: '急性非 ST 段抬高型心肌梗死。' },
          correctionSupported: true,
          documentId: 'doc-tl-2',
          provenanceId: 'prov-tl-2',
          revisionNumber: 2,
          revisionOfCompositionId: 'composition-tl-1',
          revisionReason: '结合肌钙蛋白与心电图回报更新诊断与处置',
          signedAt: '2026-12-09T06:38:00.000Z',
        },
      ],
      completedAt: '2026-12-09T06:40:00.000Z',
      consultation: {
        turns: [
          {
            id: 'turn-1',
            kind: 'text',
            messageText: '医生您好，我今天凌晨起胸口一阵阵发闷。',
            personaRevision: 1,
            recordedAt: '2026-12-09T14:30:00+08:00',
            reportReference: null,
            sequence: 1,
            source: 'persona-opening',
            speaker: 'patient',
          },
          {
            id: 'turn-2',
            kind: 'text',
            messageText: '疼痛会向左肩或后背放射吗？',
            personaRevision: null,
            recordedAt: '2026-12-09T14:31:00+08:00',
            reportReference: null,
            sequence: 2,
            source: 'doctor-typed',
            speaker: 'doctor',
          },
          {
            id: 'turn-3',
            kind: 'text',
            messageText: '有点向左肩放射，还出虚汗。',
            personaRevision: 1,
            recordedAt: '2026-12-09T14:32:00+08:00',
            reportReference: null,
            sequence: 3,
            source: 'patient-agent',
            speaker: 'patient',
          },
        ],
        version: 3,
      },
      diagnosis: {
        confirmedAt: '2026-12-09T06:34:00.000Z',
        entries: [{
          catalogItemId: 'diag-nstemi',
          code: 'I21.4',
          conditionId: 'condition-tl-1',
          conditionVersion: '1',
          display: '急性非 ST 段抬高型心肌梗死',
          role: 'primary', verificationStatus: 'confirmed' as const,
          system: 'http://hl7.org/fhir/sid/icd-10',
        }],
        id: 'diag-conf-tl-1',
        provenanceId: 'prov-diag-tl-1',
      },
      encounter: {
        id: 'encounter-timeline-1',
        status: 'completed',
        versionId: '8',
      },
      examinationRequests: [],
      imagingRequests: [],
      laboratoryRequests: [
        {
          catalogDisplay: '高敏心肌肌钙蛋白 I',
          catalogItemId: 'lab-hs-ctni',
          correctionSupported: true,
          id: 'lab-req-tl-1',
          indicationCode: 'chest-pain',
          previousReports: [],
          report: {
            acknowledgement: {
              acknowledgedAt: '2026-12-09T06:37:00.000Z',
              acknowledgedBy: 'practitioner-outpatient-doctor',
              id: 'ack-tl-1',
            },
            conclusion: '高敏心肌肌钙蛋白 I 明显升高。',
            diagnosticReportId: 'diag-rep-tl-1',
            diagnosticReportVersion: '1',
            issuedAt: '2026-12-09T06:36:00.000Z',
            results: [{
              code: '2100404B',
              critical: true,
              display: '高敏心肌肌钙蛋白 I',
              interpretation: 'high',
              observationId: 'obs-tl-1',
              unit: { code: 'ng/mL', display: 'ng/mL', system: 'http://unitsofmeasure.org' },
              value: 0.68,
            }],
            revisionNumber: 1,
            specimenId: 'spec-tl-1',
            status: 'final',
          },
          serviceRequestId: 'sr-tl-1',
          serviceRequestVersion: '1',
          status: 'acknowledged',
          taskId: 'task-tl-1',
          taskVersion: '2',
          version: 3,
        },
      ],
      medicationConclusion: {
        noMedication: {
          authoredAt: '2026-12-09T06:39:00.000Z',
          authoredByActorId: 'actor-outpatient-doctor',
          authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          id: 'no-med-tl-1',
          version: 1,
        },
      },
      pathologyRequests: [],
      patient,
      // Deliberately provide UTC Z events before +08:00 turns to verify chronological sorting
      timeline: [
        { kind: 'clinical-document-signed', occurredAt: '2026-12-09T06:33:00.000Z', reference: 'Composition/composition-tl-1', relatedReferences: [] },
        { kind: 'diagnosis-confirmed', occurredAt: '2026-12-09T06:34:00.000Z', reference: 'DiagnosisConfirmation/diag-conf-tl-1', relatedReferences: [] },
        { kind: 'prescription-draft-deleted', occurredAt: '2026-12-09T06:34:30.000Z', reference: 'ActionTrace/trace-draft-1', relatedReferences: [] },
        { kind: 'laboratory-request-issued', occurredAt: '2026-12-09T06:35:00.000Z', reference: 'ServiceRequest/sr-tl-1', relatedReferences: [] },
        { kind: 'laboratory-report-issued', occurredAt: '2026-12-09T06:36:00.000Z', reference: 'DiagnosticReport/diag-rep-tl-1', relatedReferences: [] },
        { kind: 'laboratory-report-acknowledged', occurredAt: '2026-12-09T06:37:00.000Z', reference: 'ReportAcknowledgement/ack-tl-1', relatedReferences: [] },
        { kind: 'clinical-document-revised', occurredAt: '2026-12-09T06:38:00.000Z', reference: 'Composition/composition-tl-2', relatedReferences: [] },
        { kind: 'no-medication-confirmed', occurredAt: '2026-12-09T06:39:00.000Z', reference: 'NoMedicationConclusion/no-med-tl-1', relatedReferences: [] },
        { kind: 'encounter-completed', occurredAt: '2026-12-09T06:40:00.000Z', reference: 'Encounter/encounter-timeline-1', relatedReferences: [] },
        { kind: 'consultation-recorded', occurredAt: '2026-12-09T14:30:00+08:00', reference: 'ConsultationTurn/turn-1', relatedReferences: [] },
        { kind: 'consultation-recorded', occurredAt: '2026-12-09T14:31:00+08:00', reference: 'ConsultationTurn/turn-2', relatedReferences: [] },
        { kind: 'consultation-recorded', occurredAt: '2026-12-09T14:32:00+08:00', reference: 'ConsultationTurn/turn-3', relatedReferences: [] },
      ],
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') return Response.json(catalog)
      if (url.pathname === '/api/his/v1/doctor/completed-cases') return Response.json(list)
      if (url.pathname === '/api/his/v1/doctor/completed-cases/case-timeline-1') return Response.json(detail)
      throw new Error(`Unexpected completed-cases request: ${url.pathname}`)
    }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    clients.push(client)
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={client}>
        <DoctorCompletedCaseLibrary
          locale="zh-CN"
          navigation={null}
          onOpenCorrection={() => {}}
          session={doctorSession}
        />
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    await user.click(await screen.findByRole('tab', { name: /数据血缘与审计/ }))
    await user.click(await screen.findByRole('radio', { name: '全链路审计轴 & 原始问诊' }))
    const timeline = await screen.findByRole('region', { name: '诊疗时间线' })
    const items = within(timeline).getAllByRole('listitem')

    // Consultation turns (14:30-14:32 +08:00) must sort FIRST (before 06:33Z = 14:33 +08:00) and collapse into 1 item;
    // draft deletion must not clutter the main milestone list.
    expect(items).toHaveLength(9)
    expect(items[0]!.textContent).toContain('记录问诊')
    expect(items[0]!.textContent).toContain('共 3 条对话')
    expect(items[1]!.textContent).toContain('签署病历')
    expect(items[1]!.textContent).toContain('第 1 版')
    expect(items[2]!.textContent).toContain('确认诊断')
    expect(items[2]!.textContent).toContain('急性非 ST 段抬高型心肌梗死 (I21.4)')
    expect(items[3]!.textContent).toContain('开具检验申请')
    expect(items[3]!.textContent).toContain('高敏心肌肌钙蛋白 I')
    expect(items[4]!.textContent).toContain('签发检验报告')
    expect(items[4]!.textContent).toContain('危急值')
    expect(items[4]!.textContent).toContain('0.68 ng/mL ↑')
    expect(items[6]!.textContent).toContain('修订病历')
    expect(items[6]!.textContent).toContain('第 2 版')
    expect(items[6]!.textContent).toContain('结合肌钙蛋白与心电图回报更新诊断与处置')
    expect(items[8]!.textContent).toContain('完成门诊接诊')
    expect(items[8]!.textContent).toContain('生效病历第 2 版')

    // Draft deletion is collapsed into dedicated disclosure
    const draftDisclosure = within(timeline).getByTestId('timeline-draft-actions')
    expect(draftDisclosure.hasAttribute('open')).toBe(false)
    expect(within(draftDisclosure).getByText('删除处方草稿')).toBeTruthy()

    // Clicking a FHIR provenance reference jumps to the interactive Lineage DAG inspector
    await user.click(within(timeline).getByRole('button', { name: 'Composition/composition-tl-2' }))
    const inspector = await screen.findByTestId('lineage-node-inspector')
    expect(inspector.textContent).toContain('Composition/composition-tl-2')

    // SQL on FHIR v2 analytical projection renders flattened clinical observations
    await user.click(screen.getByRole('radio', { name: '资产清单 & SQL on FHIR v2' }))
    expect(screen.getByText(/clinmesh-clinical-observations-v1/)).toBeTruthy()
    expect(screen.getByText('obs-tl-1')).toBeTruthy()

    // Document tab shows A4 record with priorMedicalHistory & auxiliaryExamination, supports zoom levels, printable marker, field matrix & v1->v2 diff
    await user.click(screen.getByRole('tab', { name: /正式病历/ }))
    expect(screen.getByText('高血压 8 年。')).toBeTruthy()
    expect(screen.getByText('待完善检查。')).toBeTruthy()
    const completedPaper = document.querySelector<HTMLElement>('[data-clinical-document-paper="printable"]')!
    expect(completedPaper).not.toBeNull()
    expect(completedPaper.getAttribute('data-emr-paper-zoom')).toBe('100')
    const completedZoomGroup = screen.getByRole('group', { name: '病历缩放比例' })
    await user.click(within(completedZoomGroup).getByRole('button', { name: '放大病历' }))
    expect(completedPaper.getAttribute('data-emr-paper-zoom')).toBe('110')
    expect(completedPaper.style.getPropertyValue('--emr-paper-scale')).toBe('1.1')
    await user.click(within(completedZoomGroup).getByRole('button', { name: '病历缩放比例 110%' }))
    await user.click(await screen.findByRole('menuitemradio', { name: '80%' }))
    expect(completedPaper.getAttribute('data-emr-paper-zoom')).toBe('80')
    expect(completedPaper.style.getPropertyValue('--emr-paper-scale')).toBe('0.8')
    await user.click(screen.getByRole('button', { name: /对比修订差异/ }))
    expect(screen.getByText(/修订留痕比对：v1/)).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: '结构化字段矩阵' }))
    expect(screen.getByText('priorMedicalHistory')).toBeTruthy()
    expect(screen.getByText('auxiliaryExamination')).toBeTruthy()

    // Diagnostics tab renders closed-loop stepper and Range Bar when reference range is available
    await user.click(screen.getByRole('tab', { name: /检验检查与闭环/ }))
    expect(screen.getByText('ServiceRequest/sr-tl-1')).toBeTruthy()
    expect(screen.getByText('obs-tl-1')).toBeTruthy()

    // Governance posture strip displays real computed metrics
    const posture = screen.getByTestId('completed-case-governance-strip')
    expect(posture.textContent).toContain('10/10 (100%)')
    expect(posture.textContent).toContain('ICD-10 · 1/1')
    expect(posture.textContent).toContain('报告已阅 1/1')
  })

  it('parses bounded, upper-only, and lower-only lab reference ranges for Range Bar visualization', () => {
    const bounded = parseLabReferenceRangeGeometry(2.4, '0.0–5.0', 'zh-CN')
    expect(bounded).toBeDefined()
    expect(bounded!.lowerTickLabel).toBe('0')
    expect(bounded!.upperTickLabel).toBe('5')
    expect(bounded!.dotPct).toBeGreaterThan(bounded!.normLeftPct)
    expect(bounded!.dotPct).toBeLessThan(bounded!.normLeftPct + bounded!.normWidthPct)

    const upperOnly = parseLabReferenceRangeGeometry(0.086, '< 0.034', 'zh-CN')
    expect(upperOnly).toBeDefined()
    expect(upperOnly!.upperTickLabel).toBe('上限 0.034')
    expect(upperOnly!.dotPct).toBeGreaterThan(upperOnly!.normWidthPct)

    const lowerOnly = parseLabReferenceRangeGeometry(46, '≥ 60', 'zh-CN')
    expect(lowerOnly).toBeDefined()
    expect(lowerOnly!.lowerTickLabel).toBe('下限 60')
    expect(lowerOnly!.dotPct).toBeLessThan(lowerOnly!.normLeftPct)

    expect(parseLabReferenceRangeGeometry('positive', '阴性', 'zh-CN')).toBeUndefined()
  })

  it('projects completed case entities onto all four SQL on FHIR v2 ViewDefinitions', () => {
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-sql-fhir-1',
      clinicalDocuments: [],
      completedAt: '2026-12-14T14:42:00+08:00',
      diagnosis: {
        confirmedAt: '2026-12-14T14:32:00+08:00',
        entries: [{
          code: 'I20.0',
          conditionId: 'cond-1',
          conditionVersion: '1',
          display: '不稳定型心绞痛',
          role: 'primary',
          system: 'http://hl7.org/fhir/sid/icd-10',
          verificationStatus: 'confirmed',
        }],
        id: 'diag-1',
        provenanceId: 'prov-1',
        revisionNumber: 1,
      },
      encounter: { id: 'enc-1', status: 'completed', versionId: '3' },
      laboratoryRequests: [],
      patient: {
        birthDate: '1968-04-12',
        gender: 'male',
        id: 'pat-1',
        identifier: 'P-001',
        name: '林致远',
        synthetic: true,
        versionId: '1',
      },
      timeline: [],
    })
    const demographics = projectCompletedCaseSqlOnFhir(detail, 'patient_demographics', 'zh-CN')
    expect(demographics.viewDefinitionId).toBe('clinmesh-patient-demographics-v1')
    expect(demographics.rows).toHaveLength(1)
    expect(demographics.rows[0]).toContain('pat-1')

    const encounters = projectCompletedCaseSqlOnFhir(detail, 'clinical_encounters', 'zh-CN')
    expect(encounters.viewDefinitionId).toBe('clinmesh-clinical-encounters-v1')
    expect(encounters.rows[0]).toContain('AMB')

    const conditions = projectCompletedCaseSqlOnFhir(detail, 'clinical_conditions', 'zh-CN')
    expect(conditions.viewDefinitionId).toBe('clinmesh-clinical-conditions-v1')
    expect(conditions.rows[0]).toContain('I20.0')

    const observations = projectCompletedCaseSqlOnFhir(detail, 'clinical_observations', 'zh-CN')
    expect(observations.viewDefinitionId).toBe('clinmesh-clinical-observations-v1')
    expect(observations.rows).toHaveLength(0)
  })

  it('renders unified medication evolution bar and revision history dialog matching DiagnosisHistory alongside timeline resolution', async () => {
    const user = userEvent.setup()
    const withdrawnRx = {
      authoredAt: '2026-12-14T14:35:00+08:00',
      authoredByName: '张医生',
      authoredByPractitionerRoleId: 'pr-doc-1',
      id: 'rx-old-1',
      items: [{
        catalogItemId: 'med-oseltamivir',
        courseDays: 5,
        display: '磷酸奥司他韦胶囊',
        doseText: '75 mg',
        frequencyCode: 'BID',
        medicationRequestId: 'mr-old-1',
        medicationRequestVersion: '2',
        quantity: 1,
        routeCode: 'PO' as const,
      }],
      number: 'CM-RX-OLD-0001',
      status: 'withdrawn' as const,
      version: 2,
      withdrawal: {
        id: 'wd-old-1',
        prescriptionId: 'rx-old-1',
        version: 1,
        withdrawnAt: '2026-12-14T14:36:00+08:00',
        withdrawnByActorId: 'actor-doc-1',
        withdrawnByPractitionerRoleId: 'pr-doc-1',
      },
      withdrawalSupported: false,
    }
    const withdrawnNoMed = {
      authoredAt: '2026-12-14T14:36:30+08:00',
      authoredByActorId: 'actor-doc-1',
      authoredByPractitionerRoleId: 'pr-doc-1',
      id: 'nm-old-1',
      version: 2,
      withdrawal: {
        conclusionId: 'nm-old-1',
        id: 'nm-wd-1',
        version: 1,
        withdrawnAt: '2026-12-14T14:37:00+08:00',
        withdrawnByActorId: 'actor-doc-1',
        withdrawnByPractitionerRoleId: 'pr-doc-1',
      },
    }
    const activeRx = {
      authoredAt: '2026-12-14T14:38:00+08:00',
      authoredByName: '张医生',
      authoredByPractitionerRoleId: 'pr-doc-1',
      id: 'rx-new-2',
      items: [{
        catalogItemId: 'med-acetaminophen',
        courseDays: 3,
        display: '对乙酰氨基酚片',
        doseText: '0.5 g',
        frequencyCode: 'PRN',
        medicationRequestId: 'mr-new-1',
        medicationRequestVersion: '1',
        quantity: 1,
        routeCode: 'PO' as const,
      }],
      number: 'CM-RX-NEW-0002',
      status: 'signed' as const,
      version: 1,
      withdrawalSupported: true,
    }
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-rx-history-1',
      clinicalDocuments: [],
      completedAt: '2026-12-14T14:42:00+08:00',
      encounter: { id: 'enc-1', status: 'completed', versionId: '4' },
      laboratoryRequests: [],
      medicationConclusion: {
        noMedicationHistory: [withdrawnNoMed],
        prescription: activeRx,
        prescriptionHistory: [activeRx, withdrawnRx],
      },
      patient: {
        birthDate: '1988-05-01',
        gender: 'female',
        id: 'pat-1',
        identifier: 'P-RX-001',
        name: '林测试',
        synthetic: true,
        versionId: '1',
      },
      timeline: [
        {
          kind: 'prescription-issued',
          occurredAt: withdrawnRx.authoredAt,
          reference: `Prescription/${withdrawnRx.id}`,
          relatedReferences: ['MedicationRequest/mr-old-1'],
        },
        {
          kind: 'prescription-withdrawn',
          occurredAt: withdrawnRx.withdrawal.withdrawnAt,
          reference: `PrescriptionWithdrawal/${withdrawnRx.withdrawal.id}`,
          relatedReferences: [`Prescription/${withdrawnRx.id}`],
        },
        {
          kind: 'no-medication-confirmed',
          occurredAt: withdrawnNoMed.authoredAt,
          reference: `NoMedicationConclusion/${withdrawnNoMed.id}`,
          relatedReferences: [],
        },
        {
          kind: 'no-medication-withdrawn',
          occurredAt: withdrawnNoMed.withdrawal.withdrawnAt,
          reference: `NoMedicationConclusionWithdrawal/${withdrawnNoMed.withdrawal.id}`,
          relatedReferences: [`NoMedicationConclusion/${withdrawnNoMed.id}`],
        },
        {
          kind: 'prescription-issued',
          occurredAt: activeRx.authoredAt,
          reference: `Prescription/${activeRx.id}`,
          relatedReferences: ['MedicationRequest/mr-new-1'],
        },
      ],
    })

    render(
      <div>
        <PrescriptionHistoryDialog catalog={undefined} conclusion={detail.medicationConclusion} locale="zh-CN" showResourceIds />
        <CompletedMedicationSection catalog={undefined} detail={detail} locale="zh-CN" showEvolution showResourceIds />
        <CompletedCaseTimeline catalog={undefined} detail={detail} locale="zh-CN" />
      </div>,
    )

    // 卡片体内不再平铺内嵌折叠手风琴，而是与当前诊断一致地展示演进摘要条 + 当前有效处方
    expect(screen.queryByRole('region', { name: '处方历史' })).toBeNull()
    expect(screen.getByText(/用药变更演进（v1 .* → v3 .*）：/)).toBeTruthy()
    expect(screen.getByText('含 2 次撤回')).toBeTruthy()
    expect(screen.getByText('+ 新增 对乙酰氨基酚片')).toBeTruthy()
    expect(screen.getByText('− 移除 磷酸奥司他韦胶囊')).toBeTruthy()
    expect(screen.getByText('MedicationRequest/mr-new-1')).toBeTruthy()

    const timelineRegion = screen.getByRole('region', { name: '诊疗时间线' })
    expect(within(timelineRegion).getByText('撤回无需用药')).toBeTruthy()
    expect(within(timelineRegion).getAllByText(/CM-RX-OLD-0001/)).toHaveLength(2)
    expect(within(timelineRegion).getByText(/CM-RX-NEW-0002/)).toBeTruthy()

    // 点击卡片头“查看修改历史”按钮，在弹窗内按版本展示差异与完整明细
    await user.click(screen.getByRole('button', { name: '查看修改历史' }))
    const dialog = await screen.findByRole('dialog', { name: '处方修改历史' })
    const rev3 = within(dialog).getByRole('region', { name: '处方版本 3' })
    expect(within(rev3).getByText('当前版本')).toBeTruthy()
    expect(within(rev3).getByText('撤回无需用药并重新开具处方')).toBeTruthy()
    expect(within(rev3).getByText('MedicationRequest/mr-new-1')).toBeTruthy()

    const rev2 = within(dialog).getByRole('region', { name: '处方版本 2' })
    expect(within(rev2).getByText('已撤回')).toBeTruthy()
    expect(within(rev2).getByText('由处方调整为无需用药')).toBeTruthy()
    expect(within(rev2).getByText('NoMedicationConclusion/nm-old-1')).toBeTruthy()

    const rev1 = within(dialog).getByRole('region', { name: '处方版本 1' })
    expect(within(rev1).getByText('初次开具处方')).toBeTruthy()
    expect(within(rev1).getByText('MedicationRequest/mr-old-1')).toBeTruthy()

    const graph = buildCompletedCaseLineageGraph(detail, undefined, 'zh-CN')
    expect(graph.nodes.filter(node => node.type === 'MedicationRequest')).toHaveLength(2)
    expect(graph.nodes.filter(node => node.type === 'Attestation')).toHaveLength(1)
    expect(graph.nodes.find(node => node.id === 'NoMedicationConclusion/nm-old-1')?.tone).toBe('warning')
    const metrics = computeCompletedCaseGovernanceMetrics(detail, undefined, 'zh-CN', graph.nodes.length)
    expect(metrics.revisionCount).toBe(2)
  })

  it('does not flag negated negative chest radiograph impressions as abnormal while still flagging positive findings', () => {
    const baseService = {
      applicability: '成人胸部疾病的初步评估',
      bodySite: '胸部',
      code: 'DX-CHEST',
      department: '放射科',
      examCode: 'chest-radiograph' as const,
      id: 'imaging-chest-radiograph',
      method: 'X 线摄影',
      modality: 'DX' as const,
      name: '胸片',
      reportSections: ['technique', 'findings', 'impression'] as const,
      version: 1,
    }
    const buildDetail = (impression: string) => doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-img-negation',
      clinicalDocuments: [],
      completedAt: '2026-12-16T09:00:00+08:00',
      encounter: { id: 'enc-img-1', status: 'completed', versionId: '3' },
      imagingRequests: [{
        id: 'img-req-1',
        indication: '排除气胸及主动脉夹层',
        previousReports: [],
        report: {
          diagnosticReportId: 'dr-img-1',
          diagnosticReportVersion: '1',
          examinedAt: '2026-12-16T08:40:00+08:00',
          findings: '双肺野透亮度正常，未见气胸及胸腔积液。',
          impression,
          issuedAt: '2026-12-16T08:45:00+08:00',
          revisionNumber: 1,
          status: 'final',
          studyId: 'study-img-1',
          technique: '数字化胸部 X 线摄影（DR）。',
        },
        service: baseService,
        serviceRequestId: 'sr-img-1',
        serviceRequestVersion: '1',
        status: 'acknowledged',
        taskId: 'task-img-1',
        taskVersion: '2',
        version: 2,
      }],
      laboratoryRequests: [],
      patient: {
        birthDate: '1959-09-15',
        gender: 'male',
        id: 'pat-img-1',
        identifier: 'P-IMG-001',
        name: '陈志远',
        synthetic: true,
        versionId: '1',
      },
      timeline: [],
    })

    const negativeMetrics = computeCompletedCaseGovernanceMetrics(
      buildDetail('1. 心、肺、膈及纵隔未见明显异常。\n2. 未见气胸、肺水肿、胸腔积液及纵隔增宽等急性胸痛相关阳性征象。'),
      undefined,
      'zh-CN',
    )
    expect(negativeMetrics.abnormalNonLabs).toHaveLength(0)

    const positiveMetrics = computeCompletedCaseGovernanceMetrics(
      buildDetail('双肺未见积液，右肺下叶见实变影。'),
      undefined,
      'zh-CN',
    )
    expect(positiveMetrics.abnormalNonLabs).toHaveLength(1)
    expect(positiveMetrics.abnormalNonLabs[0]?.title).toBe('胸片')
  })
})
