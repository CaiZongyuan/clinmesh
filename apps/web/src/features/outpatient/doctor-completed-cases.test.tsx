// @vitest-environment jsdom
import '../../shell/workspace-catalogs.ts'
import { clinicalChangesetViewSchema } from '@clinmesh/contracts/clinical-proposal'
import {
  clinicalCatalogSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  type SessionContext,
} from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CompletedCaseOverviewTab } from './completed-case-overview-tab.tsx'
import { DoctorCompletedCaseLibrary } from './doctor-completed-cases.tsx'
import {
  computeCompletedCaseGovernanceMetrics,
  hasPositiveImpressionFinding,
  IMAGING_ABNORMAL_PATTERN,
  parseLabReferenceRangeGeometry,
  projectCompletedCaseSqlOnFhir,
  resolveCompletedMedicationHistory,
} from './completed-case-governance-model.ts'
import { computeMedicationEvolutionTags } from './completed-case-medication-history.tsx'
import { CompletedMedicationSection } from './completed-case-visual-primitives.tsx'
import { examinationFixture } from './examination.test-support.ts'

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

describe('DoctorCompletedCaseLibrary prescription check elements', () => {
  it('W4-7b 完诊病例按患者读取闭环，仅从当前就诊发起回诊', async () => {
    const patient = { id: 'pat', identifier: 'SYN-RETURN', name: '合成回诊患者', synthetic: true, versionId: '1' }
    const detail = { caseId: 'case', patient, completedAt: '2026-08-24T01:00:00Z', encounter: { id: 'enc', status: 'completed', versionId: '6' }, clinicalDocuments: [], laboratoryRequests: [], examinationRequests: [examinationFixture()], timeline: [] }
    const followups: unknown[] = []
    const requests: unknown[] = []
    let key = ''
    let detailReads = 0
    const lookups: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/doctor/completed-cases') return Response.json({ items: [{ caseId: detail.caseId, patient, completedAt: detail.completedAt, encounterId: 'enc', encounterVersion: '6' }], page: 1, pageSize: 20, total: 1 })
      if (url.pathname.endsWith('/completed-cases/case')) { detailReads++; return Response.json(detail) }
      if (url.pathname.endsWith('/catalogs/clinical')) return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (url.pathname.endsWith('/longitudinal/closures') && url.search === '?patientId=pat') return Response.json({ closures: ['other', 'enc'].map(originEncounterId => ({
        closureId: `closure-${originEncounterId}`, kind: 'in-flight-encounter', patientId: 'pat', originEncounterId, taskId: 'task',
        ownerRoleId: doctorSession.actor.practitionerRoleId, organizationId: 'org', status: 'awaiting-report', revision: 1, contact: 'not-required',
        pendingRequestIds: ['req'], cancelledRequestIds: [], reports: [], criticalAlerts: null, dueAt: null, escalationDeadlineAt: null,
      })) })
      if (url.pathname.endsWith('/closures/abnormal-followup')) {
        followups.push(JSON.parse(String(init?.body)))
        return Response.json({ auditId: 'audit', requestId: 'request', effects: [], warnings: [], data: { closureId: 'abnormal' } })
      }
      if (url.pathname.endsWith('/closures/return-visit')) {
        requests.push(JSON.parse(String(init?.body)))
        key = new Headers(init?.headers).get('Idempotency-Key')!
        throw new TypeError('合成响应丢失')
      }
      if (url.pathname.endsWith('/command-receipts')) {
        lookups.push(url.search)
        return Response.json({ operationId: 'longitudinal.closure.return-visit', idempotencyKey: key, status: 'completed',
          response: { auditId: 'audit', requestId: 'request', effects: [], warnings: [], data: {
            accountId: 'account', caseId: 'new', consultationVersion: 1, doctorTaskId: 'task', doctorTaskVersion: '1',
            encounterId: 'new-enc', encounterVersion: '1', initialTaskId: 'task', intakeSource: 'return-window', patientId: 'pat',
            registrationId: 'reg', registrationNumber: 'SYN-1', responsiblePractitionerRoleId: doctorSession.actor.practitionerRoleId,
            status: 'first-visit', originEncounterId: 'enc', paymentPolicy: 'waived',
          } } })
      }
      return Response.json({}, { status: 409 })
    }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client)
    render(<QueryClientProvider client={client}><DoctorCompletedCaseLibrary locale="zh-CN" navigation={null} onOpenCorrection={() => {}} session={{ ...doctorSession, enabledModules: ['outpatient', 'longitudinal-care'] }} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    await user.click(await screen.findByRole('button', { name: '检查结果闭环' }))
    const followup = await screen.findByRole('button', { name: '异常随访' })
    expect(followup.closest('[data-agent-hidden]')).not.toBeNull()
    await user.click(followup)
    await screen.findByText('已登记追踪。')
    expect(followups).toEqual([{ input: { patientId: 'pat', serviceRequestId: 'service-ecg', reportId: 'report-ecg', reportVersion: 1, priority: 'routine' } }])
    const returnVisit = await screen.findByRole('button', { name: '72 小时免收回诊' })
    expect(returnVisit.closest('[data-agent-hidden]')).not.toBeNull()
    await user.click(returnVisit)
    expect(requests).toEqual([{ input: { patientId: 'pat', closureId: 'closure-enc' } }])
    expect(key).toBeTruthy()
    await user.keyboard('{Escape}')
    await user.click(await screen.findByRole('button', { name: '检查结果闭环' }))
    const recover = await screen.findByRole('button', { name: '恢复原闭环操作' })
    expect(recover.closest('[data-agent-hidden]')).not.toBeNull()
    await user.click(recover)
    await screen.findByText('已建回诊病例，请在接诊队列查看。')
    expect(lookups).toEqual([`?operationId=longitudinal.closure.return-visit&idempotencyKey=${key}`])
    expect(requests).toHaveLength(1)
    await waitFor(() => expect(detailReads).toBe(2))
  })
  it.each([
    ['issued', '待执行', 'Pending'],
    ['accepted', '待执行', 'Pending'],
    ['in-progress', '检查中', 'In progress'],
    ['reported', '待查看', 'Unread'],
    ['acknowledged', '已复核', 'Acknowledged'],
    ['generation-failed', '未出结果', 'No result'],
    ['cancelled', '已取消', 'Cancelled'],
  ] as const)('完诊回看检验与功能检查统一状态词：%s', async (status, zh, en) => {
    const patient = { id: 'patient-status', identifier: 'SYN-STATUS', name: '合成状态患者', synthetic: true, versionId: '1' }
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-status', patient, completedAt: '2026-10-10T12:00:00+08:00',
      encounter: { id: 'encounter-status', status: 'completed', versionId: '1' }, clinicalDocuments: [], timeline: [],
      imagingRequests: [], pathologyRequests: [], examinationRequests: [{ ...examinationFixture(), status }],
      laboratoryRequests: [{ id: 'laboratory-status', indicationCode: 'clinical-evaluation', catalogItemId: 'lab-status', catalogDisplay: '合成检验', previousReports: [], status,
        ...(status === 'reported' || status === 'acknowledged' ? { report: {
          diagnosticReportId: 'lab-report-status', diagnosticReportVersion: '1', issuedAt: '2026-10-10T10:00:00+08:00',
          revisionNumber: 1, status: 'final', specimenId: 'specimen-status', conclusion: '合成检验结论',
          ...(status === 'acknowledged' ? { acknowledgement: { id: 'ack-status', acknowledgedAt: '2026-10-10T11:00:00+08:00', acknowledgedBy: 'doctor' } } : {}),
          results: examinationFixture().report!.results.map(result => ({ ...result, observationId: 'observation-status' })),
        } } : {}),
        serviceRequestId: 'service-lab', serviceRequestVersion: '1', taskId: 'task-lab', taskVersion: '1', version: 1 }],
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (path === '/api/his/v1/doctor/completed-cases') return Response.json({ items: [{ caseId: detail.caseId, patient, completedAt: detail.completedAt, encounterId: detail.encounter.id, encounterVersion: '1' }], page: 1, pageSize: 20, total: 1 })
      if (path === '/api/his/v1/doctor/completed-cases/case-status') return Response.json(detail)
      throw new Error(`Unexpected status request: ${path}`)
    }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    for (const [locale, label, openLabel, diagTabPattern] of [
      ['zh-CN', zh, `查看病例 ${patient.name}`, /检验检查与闭环/],
      ['en-US', en, `View case ${patient.name}`, /Diagnostics/],
    ] as const) {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      clients.push(client)
      const user = userEvent.setup()
      const rendered = render(<QueryClientProvider client={client}><DoctorCompletedCaseLibrary locale={locale} navigation={null} onOpenCorrection={() => {}} session={doctorSession} /></QueryClientProvider>)
      await user.click(await screen.findByRole('button', { name: openLabel }))
      await user.click(await screen.findByRole('tab', { name: diagTabPattern }))
      for (const title of ['常规十二导联心电图', '合成检验']) {
        const header = (await screen.findByText(title)).closest<HTMLElement>('[data-slot="card-header"]')
        expect(header).not.toBeNull()
        if (header === null) throw new Error(`Missing card header for ${title}`)
        expect(within(header).getByText(label, { selector: '[data-slot="badge"]' })).toBeTruthy()
      }
      rendered.unmount()
    }
  })

  it('从完诊病例入口读取关闭态变更并只读展示迟到退回', async () => {
    const patient = { id: 'late-patient', identifier: 'SYN-LATE', name: '合成迟到退回患者', synthetic: true, versionId: '1' }
    const detail = doctorCompletedCaseDetailSchema.parse({ caseId: 'late-case', patient, completedAt: '2026-08-24T01:00:00Z', encounter: { id: 'late-encounter', status: 'completed', versionId: '6' }, clinicalDocuments: [], laboratoryRequests: [], timeline: [] })
    const changeset = clinicalChangesetViewSchema.parse({ changesetId: 'late-changeset', patientId: patient.id, subjectKind: 'outpatient', subjectId: detail.caseId,
      rev: 3, status: 'closed', closedReason: 'encounter-completed', closedAt: detail.completedAt, openedByActorId: doctorSession.actor.actorId,
      createdAt: detail.completedAt, updatedAt: detail.completedAt, attentionReason: null, lastPreviewRev: null, lastPreviewAt: null,
      groups: [{ groupId: 'late-rx', groupKind: 'prescription-sheet', investigationKind: null, orderAction: null, stepNo: 3, createdSeq: 1,
        status: 'committed', payload: { items: [] }, lockedFieldPaths: [], agentDrafts: [], executionBinding: 'external-write-port',
        downstreamStatus: 'returned', downstreamSource: 'external-system', downstreamReason: '完诊后医院审方退回', returnResolution: null,
        createdAt: detail.completedAt, updatedAt: '2026-08-24T02:00:00Z' }] })
    const paths: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost'); paths.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (url.pathname === '/api/his/v1/doctor/completed-cases') return Response.json({ items: [{ caseId: detail.caseId, patient, completedAt: detail.completedAt, encounterId: detail.encounter.id, encounterVersion: '6' }], page: 1, pageSize: 20, total: 1 })
      if (url.pathname === `/api/his/v1/doctor/completed-cases/${detail.caseId}`) return Response.json(detail)
      if (url.pathname === '/api/his/v1/clinical-changesets') return Response.json({ subjectKind: 'outpatient', subjectId: detail.caseId, changeset })
      throw new Error(`Unexpected late-return request: ${url.pathname}`)
    }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client)
    render(<QueryClientProvider client={client}><DoctorCompletedCaseLibrary locale="zh-CN" navigation={null} onOpenCorrection={() => {}} session={{ ...doctorSession, enabledModules: ['outpatient', 'clinical-proposal'] }} /></QueryClientProvider>)
    await userEvent.setup().click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    expect(await screen.findByText('完诊后医院审方退回')).toBeTruthy()
    expect(screen.getByText('医院系统')).toBeTruthy()
    expect(paths).toContain(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${detail.caseId}`)
    expect(screen.queryByRole('button', { name: '修改后重签' })).toBeNull()
    expect(screen.queryByRole('button', { name: '放弃本组' })).toBeNull()
  })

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
        prescriptions: [{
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
        }],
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

  it('renders examination previousReports revision chain and correction reasons after post-completion corrections', async () => {
    const patient = {
      birthDate: '1978-06-12',
      gender: 'male',
      id: 'patient-completed-exam-rev-1',
      identifier: 'CM-SYN-COMPLETED-EXAM-001',
      name: '合成完诊检查更正患者',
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
        caseId: 'case-completed-exam-rev-1',
        completedAt: '2026-08-24T09:00:00+08:00',
        encounterId: 'encounter-completed-exam-rev-1',
        encounterVersion: '6',
        patient,
      }],
      page: 1,
      pageSize: 20,
      total: 1,
    })
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-completed-exam-rev-1',
      clinicalDocuments: [],
      completedAt: '2026-08-24T09:00:00+08:00',
      encounter: {
        id: 'encounter-completed-exam-rev-1',
        status: 'completed',
        versionId: '6',
      },
      examinationRequests: [{
        id: 'exam-req-completed-1',
        indication: '活动后心悸复查',
        authoredAt: '2026-08-24T08:10:00+08:00',
        previousReports: [
          {
            diagnosticReportId: 'exam-report-v1',
            diagnosticReportVersion: '1',
            examinedAt: '2026-08-24T08:20:00+08:00',
            findings: '心室率：72次/分',
            impression: '第一版结论：窦性心律正常。',
            issuedAt: '2026-08-24T08:25:00+08:00',
            results: [{
              code: 'ventricular-rate',
              display: '心室率',
              interpretation: 'normal',
              referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
              unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' },
              value: 72,
            }],
            revisionNumber: 1,
            status: 'final',
            technique: '常规十二导联心电图',
          },
          {
            diagnosticReportId: 'exam-report-v2',
            diagnosticReportVersion: '1',
            examinedAt: '2026-08-24T09:30:00+08:00',
            findings: '心室率：78次/分',
            impression: '第二版结论：窦性心律，轻度 ST 段压低。',
            issuedAt: '2026-08-24T09:35:00+08:00',
            results: [{
              code: 'ventricular-rate',
              display: '心室率',
              interpretation: 'normal',
              referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
              unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' },
              value: 78,
            }],
            revisionNumber: 2,
            revisionOfDiagnosticReportId: 'exam-report-v1',
            revisionReason: '完诊后第一次复核波形更正',
            status: 'corrected',
            technique: '常规十二导联心电图',
          },
        ],
        report: {
          diagnosticReportId: 'exam-report-v3',
          diagnosticReportVersion: '1',
          examinedAt: '2026-08-24T10:10:00+08:00',
          findings: '心室率：82次/分',
          impression: '第三版结论：窦性心律，偶发房性期前收缩。',
          issuedAt: '2026-08-24T10:15:00+08:00',
          results: [{
            code: 'ventricular-rate',
            display: '心室率',
            interpretation: 'normal',
            referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
            unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' },
            value: 82,
          }],
          revisionNumber: 3,
          revisionOfDiagnosticReportId: 'exam-report-v2',
          revisionReason: '完诊后第二次复核节律条更正',
          status: 'corrected',
          technique: '常规十二导联心电图',
        },
        service: {
          applicability: '成人心血管疾病评估与随访',
          bodySite: '心脏',
          code: 'ECG-12',
          department: '心电图室',
          examCode: 'ecg-12-lead',
          id: 'examination-ecg-12-lead',
          method: '常规十二导联心电图',
          modality: 'ECG',
          name: '十二导联心电图',
          reportSections: ['technique', 'findings', 'impression'],
          version: 1,
        },
        serviceRequestId: 'sr-completed-exam-1',
        serviceRequestVersion: '2',
        status: 'reported',
        taskId: 'task-completed-exam-1',
        taskVersion: '4',
        version: 6,
      }],
      imagingRequests: [],
      laboratoryRequests: [],
      pathologyRequests: [],
      patient,
      timeline: [{
        kind: 'encounter-completed',
        occurredAt: '2026-08-24T09:00:00+08:00',
        reference: 'Encounter/encounter-completed-exam-rev-1',
        relatedReferences: [],
      }],
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') return Response.json(catalog)
      if (url.pathname === '/api/his/v1/doctor/completed-cases') return Response.json(list)
      if (url.pathname === '/api/his/v1/doctor/completed-cases/case-completed-exam-rev-1') return Response.json(detail)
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
    await user.click(await screen.findByRole('tab', { name: /检验检查与闭环/ }))
    expect(await screen.findByText('第三版结论：窦性心律，偶发房性期前收缩。')).toBeTruthy()
    expect(screen.getByText(/更正原因：完诊后第二次复核节律条更正/)).toBeTruthy()
    const summary = screen.getByText('历史报告 · 2')
    expect(summary).toBeTruthy()
    await user.click(summary)
    expect(screen.getByText('第一版结论：窦性心律正常。')).toBeTruthy()
    expect(screen.getByText('第二版结论：窦性心律，轻度 ST 段压低。')).toBeTruthy()
    expect(screen.getByText(/更正原因：完诊后第一次复核波形更正/)).toBeTruthy()
    expect(screen.queryByText('已更正')).toBeNull()
  })

  it('完诊病例已签署病历统一复用清洁 A4 公文纸张展示患者信息、只读印象诊断、签字栏并支持缩放与打印', async () => {
    const patient = {
      birthDate: '1982-05-10',
      gender: 'male',
      id: 'patient-completed-a4',
      identifier: 'PAT-COMPLETED-A4',
      name: '赵建国',
      synthetic: true,
      versionId: '2',
    }
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-completed-a4',
      completedAt: '2026-12-21T10:30:00+08:00',
      encounter: { id: 'enc-completed-a4', status: 'completed', versionId: '3' },
      patient,
      diagnosis: {
        confirmedAt: '2026-12-21T10:10:00+08:00',
        id: 'dx-completed-a4',
        provenanceId: 'prov-dx-completed-a4',
        revisionNumber: 1,
        entries: [
          {
            catalogItemId: 'dx-htn',
            code: 'I10',
            conditionId: 'cond-2',
            conditionVersion: '1',
            display: '原发性高血压',
            role: 'secondary',
            system: 'http://hl7.org/fhir/sid/icd-10',
            verificationStatus: 'provisional',
          },
          {
            catalogItemId: 'dx-cad',
            code: 'I20.8',
            conditionId: 'cond-1',
            conditionVersion: '1',
            display: '稳定型心绞痛',
            role: 'primary',
            system: 'http://hl7.org/fhir/sid/icd-10',
            verificationStatus: 'confirmed',
          },
        ],
      },
      clinicalDocuments: [{
        bundleId: 'bundle-completed-a4-1',
        compositionId: 'comp-completed-a4-1',
        compositionVersion: '1',
        content: {
          chiefComplaint: '活动后胸闷 1 月。',
          historyOfPresentIllness: '快走 200 米后胸骨后发闷，休息缓解。',
          priorMedicalHistory: '高血压病史 5 年。',
          physicalExamination: '双肺呼吸音清，心律齐。',
          auxiliaryExamination: '心电图见轻度 ST 段压低。',
          assessment: '考虑稳定型心绞痛。',
          disposition: '规范二级预防药物治疗。',
          followUp: '2 周后心内科门诊复诊。',
        },
        documentId: 'doc-completed-a4-1',
        provenanceId: 'prov-completed-a4-1',
        revisionNumber: 1,
        signedAt: '2026-12-21T10:20:00+08:00',
      }],
      laboratoryRequests: [],
      timeline: [],
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (path === '/api/his/v1/doctor/completed-cases') {
        return Response.json({
          items: [{ caseId: detail.caseId, completedAt: detail.completedAt, encounterId: detail.encounter.id, encounterVersion: '3', patient }],
          page: 1,
          pageSize: 20,
          total: 1,
        })
      }
      if (path === `/api/his/v1/doctor/completed-cases/${detail.caseId}`) return Response.json(detail)
      throw new Error(`Unexpected completed A4 request: ${path}`)
    }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={client}>
        <DoctorCompletedCaseLibrary locale="zh-CN" navigation={null} onOpenCorrection={() => {}} session={doctorSession} />
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    await user.click(await screen.findByRole('tab', { name: /正式病历/ }))
    const paper = await screen.findByRole('article')
    expect(paper.getAttribute('data-emr-paper-mode')).toBe('clean')
    expect(paper.textContent).toContain('ClinMesh 医疗中心')
    expect(within(paper).getByRole('group', { name: '患者就诊信息' }).textContent).toContain('PAT-COMPLETED-A4')
    const impression = paper.querySelector<HTMLElement>('[data-clinical-document-section="impression-diagnosis"]')!
    const diagItems = within(impression).getAllByRole('listitem')
    expect(diagItems.map(item => item.textContent)).toEqual([
      expect.stringContaining('1. 稳定型心绞痛'),
      expect.stringContaining('2. 原发性高血压'),
    ])
    expect(within(paper).getByRole('group', { name: '医生签字栏' }).textContent).toContain('电子病历已签章生效')

    await user.click(screen.getByRole('button', { name: '放大病历' }))
    expect(paper.getAttribute('data-emr-paper-zoom')).toBe('110')

    let printedTarget: HTMLElement | null = null
    vi.stubGlobal('print', vi.fn(() => {
      printedTarget = document.querySelector('[data-print-record]')
    }))
    await user.click(screen.getByRole('button', { name: '打印病历' }))
    expect(printedTarget).toBe(paper)
    expect(paper.hasAttribute('data-print-record')).toBe(false)
  })

  it('supports five-tab governance posture, document diff/matrix, lineage DAG jump, and SQL on FHIR v2 projection', async () => {
    const patient = {
      birthDate: '1970-04-12',
      gender: 'male',
      id: 'pat-gov-1',
      identifier: 'P-GOV-001',
      name: '合成治理患者',
      synthetic: true,
      versionId: '1',
    } as const
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-gov-1',
      clinicalDocuments: [
        {
          bundleId: 'bundle-gov-1',
          compositionId: 'comp-gov-1',
          compositionVersion: '1',
          content: {
            allergyHistory: '否认药物过敏。',
            assessment: '初诊待查胸闷原因。',
            auxiliaryExamination: '待完善检验。',
            chiefComplaint: '活动后胸闷一周。',
            disposition: '完善心肌损伤标志物。',
            familyHistory: '父亲有高血压史。',
            followUp: '结果回报后复诊。',
            historyOfPresentIllness: '近一周快走后胸闷。',
            physicalExamination: '双肺清，心律齐。',
            priorMedicalHistory: '高血压 8 年。',
          },
          correctionSupported: true,
          documentId: 'doc-gov-1',
          provenanceId: 'prov-gov-1',
          revisionNumber: 1,
          signedAt: '2026-12-14T14:15:00+08:00',
        },
        {
          bundleId: 'bundle-gov-2',
          compositionId: 'comp-gov-2',
          compositionVersion: '1',
          content: {
            allergyHistory: '否认药物过敏。',
            assessment: '不稳定型心绞痛。',
            auxiliaryExamination: '高敏肌钙蛋白升高。',
            chiefComplaint: '活动后胸闷一周。',
            disposition: '规范抗血小板及调脂治疗。',
            familyHistory: '父亲有高血压史。',
            followUp: '3 日内复诊。',
            historyOfPresentIllness: '近一周快走后胸闷。',
            physicalExamination: '双肺清，心律齐。',
            priorMedicalHistory: '高血压 8 年。',
          },
          correctionSupported: true,
          documentId: 'doc-gov-2',
          provenanceId: 'prov-gov-2',
          revisionNumber: 2,
          revisionOfCompositionId: 'comp-gov-1',
          revisionReason: '结合心肌标志物回报修订评估与处置。',
          signedAt: '2026-12-14T14:35:00+08:00',
        },
      ],
      completedAt: '2026-12-14T14:42:00+08:00',
      diagnosis: {
        confirmedAt: '2026-12-14T14:32:00+08:00',
        confirmedByDisplay: '门诊主治医生',
        entries: [{
          catalogItemId: 'dx-ua',
          code: 'I20.0',
          conditionId: 'cond-gov-2',
          conditionVersion: '1',
          display: '不稳定型心绞痛',
          role: 'primary',
          system: 'http://hl7.org/fhir/sid/icd-10',
          verificationStatus: 'confirmed',
        }],
        id: 'dx-conf-gov-2',
        provenanceId: 'prov-dx-gov-2',
        revisionNumber: 2,
        supersedesConfirmationId: 'dx-conf-gov-1',
      },
      diagnosisHistory: [
        {
          confirmedAt: '2026-12-14T14:12:00+08:00',
          confirmedByDisplay: '门诊主治医生',
          entries: [{
            catalogItemId: 'dx-ua',
            code: 'I20.0',
            conditionId: 'cond-gov-1',
            conditionVersion: '1',
            display: '不稳定型心绞痛',
            role: 'primary',
            system: 'http://hl7.org/fhir/sid/icd-10',
            verificationStatus: 'provisional',
          }],
          id: 'dx-conf-gov-1',
          provenanceId: 'prov-dx-gov-1',
          revisionNumber: 1,
        },
        {
          confirmedAt: '2026-12-14T14:32:00+08:00',
          confirmedByDisplay: '门诊主治医生',
          entries: [{
            catalogItemId: 'dx-ua',
            code: 'I20.0',
            conditionId: 'cond-gov-2',
            conditionVersion: '1',
            display: '不稳定型心绞痛',
            role: 'primary',
            system: 'http://hl7.org/fhir/sid/icd-10',
            verificationStatus: 'confirmed',
          }],
          id: 'dx-conf-gov-2',
          provenanceId: 'prov-dx-gov-2',
          revisionNumber: 2,
          supersedesConfirmationId: 'dx-conf-gov-1',
        },
      ],
      encounter: { id: 'enc-gov-1', status: 'completed', versionId: '4' },
      laboratoryRequests: [{
        authoredAt: '2026-12-14T14:16:00+08:00',
        catalogDisplay: '心肌损伤标志物',
        catalogItemId: 'lab-trop',
        correctionSupported: false,
        id: 'lab-req-gov-1',
        indicationCode: 'chest-pain',
        previousReports: [],
        report: {
          acknowledgement: {
            acknowledgedAt: '2026-12-14T14:30:00+08:00',
            acknowledgedBy: 'actor-outpatient-doctor',
            id: 'ack-gov-1',
          },
          conclusion: '高敏肌钙蛋白 I 升高，提示心肌损伤可能。',
          diagnosticReportId: 'dr-gov-1',
          diagnosticReportVersion: '1',
          issuedAt: '2026-12-14T14:28:00+08:00',
          results: [{
            code: '89579-7',
            critical: true,
            display: '高敏肌钙蛋白 I',
            interpretation: 'high',
            observationId: 'obs-gov-1',
            referenceRange: { high: 0.034, text: '< 0.034 ng/mL' },
            unit: { code: 'ng/mL', display: 'ng/mL', system: 'http://unitsofmeasure.org' },
            value: 0.086,
          }],
          revisionNumber: 1,
          specimenId: 'spec-gov-1',
          status: 'final',
        },
        serviceRequestId: 'sr-gov-1',
        serviceRequestVersion: '1',
        status: 'acknowledged',
        taskId: 'task-gov-1',
        taskVersion: '2',
        version: 2,
      }],
      patient,
      timeline: [
        {
          kind: 'diagnosis-confirmed',
          occurredAt: '2026-12-14T14:12:00+08:00',
          reference: 'DiagnosisConfirmation/dx-conf-gov-1',
          relatedReferences: ['Condition/cond-gov-1', 'Provenance/prov-dx-gov-1'],
        },
        {
          kind: 'clinical-document-signed',
          occurredAt: '2026-12-14T14:15:00+08:00',
          reference: 'Composition/comp-gov-1',
          relatedReferences: ['Bundle/bundle-gov-1'],
        },
        {
          kind: 'diagnosis-confirmed',
          occurredAt: '2026-12-14T14:32:00+08:00',
          reference: 'DiagnosisConfirmation/dx-conf-gov-2',
          relatedReferences: ['Condition/cond-gov-2', 'Provenance/prov-dx-gov-2'],
        },
        {
          kind: 'clinical-document-revised',
          occurredAt: '2026-12-14T14:35:00+08:00',
          reference: 'Composition/comp-gov-2',
          relatedReferences: ['Composition/comp-gov-1'],
        },
        {
          kind: 'prescription-draft-deleted',
          occurredAt: '2026-12-14T14:36:00+08:00',
          reference: 'PrescriptionDraft/draft-gov-1',
          relatedReferences: [],
        },
        {
          kind: 'encounter-completed',
          occurredAt: '2026-12-14T14:42:00+08:00',
          reference: 'Encounter/enc-gov-1',
          relatedReferences: [],
        },
      ],
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (path === '/api/his/v1/doctor/completed-cases') {
        return Response.json({
          items: [{ caseId: detail.caseId, completedAt: detail.completedAt, encounterId: detail.encounter.id, encounterVersion: '4', patient }],
          page: 1,
          pageSize: 20,
          total: 1,
        })
      }
      if (path === `/api/his/v1/doctor/completed-cases/${detail.caseId}`) return Response.json(detail)
      throw new Error(`Unexpected gov request: ${path}`)
    }))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={client}>
        <DoctorCompletedCaseLibrary locale="zh-CN" navigation={null} onOpenCorrection={() => {}} session={doctorSession} />
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    const posture = await screen.findByTestId('completed-case-governance-strip')
    expect(posture.textContent).toContain('10/10 (100%)')
    expect(posture.textContent).toContain('ICD-10 · 1/1')
    expect(posture.textContent).toContain('报告已阅 1/1')

    // Document tab: diff (semantic del hidden on print + ins) + field matrix
    await user.click(screen.getByRole('tab', { name: /正式病历/ }))
    expect(screen.getByText('高血压 8 年。')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /对比修订差异/ }))
    expect(screen.getByText(/修订留痕比对：v1/)).toBeTruthy()
    const deletedText = screen.getByText('初诊待查胸闷原因。', { selector: 'del' })
    expect(deletedText.classList.contains('cm-emr-print-hide')).toBe(true)
    expect(screen.getByText('不稳定型心绞痛。', { selector: 'ins' })).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: '结构化字段矩阵' }))
    expect(screen.getByText('priorMedicalHistory')).toBeTruthy()
    expect(screen.getByText('auxiliaryExamination')).toBeTruthy()

    // Diagnostics tab: ServiceRequest + Observation
    await user.click(screen.getByRole('tab', { name: /检验检查与闭环/ }))
    expect(screen.getByText('ServiceRequest/sr-gov-1')).toBeTruthy()
    expect(screen.getByText('obs-gov-1')).toBeTruthy()

    // Diagnosis & Medication tab: DiagnosisHistory modal with v1 -> v2 diff
    await user.click(screen.getByRole('tab', { name: /诊断与用药/ }))
    await user.click(screen.getByRole('button', { name: '查看修改历史' }))
    const dxHistoryDialog = within(await screen.findByRole('dialog', { name: '诊断修改历史' }))
    expect(within(dxHistoryDialog.getByRole('region', { name: '诊断版本 2' })).getByText(/不稳定型心绞痛：诊断状态 初步诊断 → 确诊/)).toBeTruthy()
    expect(within(dxHistoryDialog.getByRole('region', { name: '诊断版本 1' })).getByText('初次记录')).toBeTruthy()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '诊断修改历史' })).toBeNull())

    // Lineage tab: Audit trail -> click FHIR reference -> DAG inspector -> SQL on FHIR v2
    await user.click(screen.getByRole('tab', { name: /数据血缘与审计/ }))
    await user.click(screen.getByRole('radio', { name: '全链路审计轴 & 原始问诊' }))
    const timeline = await screen.findByRole('region', { name: '诊疗时间线' })
    expect(within(timeline).getByText('版本 1')).toBeTruthy()
    expect(within(timeline).getByText('版本 2')).toBeTruthy()
    expect(within(timeline).getByText(/不稳定型心绞痛 \(I20\.0\) · 初步诊断/)).toBeTruthy()
    expect(within(timeline).getByText(/不稳定型心绞痛 \(I20\.0\) · 确诊/)).toBeTruthy()
    const draftDisclosure = within(timeline).getByTestId('timeline-draft-actions')
    expect(draftDisclosure.hasAttribute('open')).toBe(false)
    expect(within(draftDisclosure).getByText('删除处方草稿')).toBeTruthy()

    await user.click(within(timeline).getByRole('button', { name: 'Composition/comp-gov-2' }))
    const inspector = await screen.findByTestId('lineage-node-inspector')
    expect(inspector.textContent).toContain('Composition/comp-gov-2')

    await user.click(screen.getByRole('radio', { name: '资产清单 & SQL on FHIR v2' }))
    expect(screen.getByText(/clinmesh-clinical-observations-v1/)).toBeTruthy()
    expect(screen.getByText('obs-gov-1')).toBeTruthy()
  })

  it('parses bounded, upper-only, lower-only lab ranges, guards negated impressions, and projects SQL on FHIR v2 views', () => {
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
    expect(hasPositiveImpressionFinding('双肺未见明显异常，无气胸及积液。', IMAGING_ABNORMAL_PATTERN)).toBe(false)
    expect(hasPositiveImpressionFinding('右肺下叶见斑片状渗出影。', IMAGING_ABNORMAL_PATTERN)).toBe(true)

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
      laboratoryRequests: [{
        authoredAt: '2026-12-14T14:16:00+08:00',
        catalogDisplay: '心肌损伤标志物',
        catalogItemId: 'lab-trop',
        correctionSupported: false,
        id: 'lab-req-sql-1',
        indicationCode: 'chest-pain',
        previousReports: [],
        report: {
          conclusion: '高敏肌钙蛋白 I 升高。',
          diagnosticReportId: 'dr-sql-1',
          diagnosticReportVersion: '1',
          issuedAt: '2026-12-14T14:28:00+08:00',
          results: [{
            code: '89579-7',
            critical: true,
            display: '高敏肌钙蛋白 I',
            interpretation: 'high',
            observationId: 'obs-sql-1',
            referenceRange: { high: 0.034, text: '< 0.034 ng/mL' },
            unit: { code: 'ng/mL', display: 'ng/mL', system: 'http://unitsofmeasure.org' },
            value: 0.086,
          }],
          revisionNumber: 1,
          specimenId: 'spec-sql-1',
          status: 'final',
        },
        serviceRequestId: 'sr-sql-1',
        serviceRequestVersion: '1',
        status: 'reported',
        taskId: 'task-sql-1',
        taskVersion: '1',
        version: 1,
      }],
      medicationConclusion: {
        prescriptions: [],
        prescriptionHistory: [{
          authoredAt: '2026-12-14T14:36:00+08:00',
          authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          id: 'rx-returned-1',
          items: [{
            catalogItemId: 'medication-oseltamivir',
            courseDays: 5,
            display: '磷酸奥司他韦胶囊',
            doseText: '75 mg',
            frequencyCode: 'BID',
            medicationRequestId: 'mr-returned-1',
            medicationRequestVersion: '1',
            quantity: 10,
            routeCode: 'PO',
          }],
          number: 'RX-RET-001',
          status: 'returned',
          version: 1,
          withdrawalSupported: false,
        }],
      },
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

    const metrics = computeCompletedCaseGovernanceMetrics(detail, undefined, 'zh-CN')
    expect(metrics.medicationClosureLabel).toBe('处方已退回')
    expect(metrics.medicationClosureTone).toBe('warning')

    expect(projectCompletedCaseSqlOnFhir(detail, 'patient_demographics', 'zh-CN').rows[0]).toContain('pat-1')
    expect(projectCompletedCaseSqlOnFhir(detail, 'clinical_encounters', 'zh-CN').rows[0]).toContain('AMB')
    expect(projectCompletedCaseSqlOnFhir(detail, 'clinical_conditions', 'zh-CN').rows[0]).toContain('I20.0')
    const observations = projectCompletedCaseSqlOnFhir(detail, 'clinical_observations', 'zh-CN')
    expect(observations.rows).toHaveLength(1)
    expect(observations.rows[0]).toEqual([
      'obs-sql-1',
      'pat-1',
      'enc-1',
      'final',
      'http://loinc.org',
      '89579-7',
      '高敏肌钙蛋白 I',
      '0.086',
      'ng/mL',
      '—',
      '2026-12-14T14:28:00+08:00',
      'urn:clinmesh:operational:outpatient',
    ])

    const withdrawnNoMedDetail = doctorCompletedCaseDetailSchema.parse({
      ...detail,
      laboratoryRequests: [],
      medicationConclusion: {
        noMedication: {
          authoredAt: '2026-12-14T14:30:00+08:00',
          authoredByActorId: 'actor-outpatient-doctor',
          authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          id: 'no-med-withdrawn-1',
          version: 2,
          withdrawal: {
            conclusionId: 'no-med-withdrawn-1',
            id: 'no-med-withdrawal-1',
            version: 1,
            withdrawnAt: '2026-12-14T14:35:00+08:00',
            withdrawnByActorId: 'actor-outpatient-doctor',
            withdrawnByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          },
        },
      },
    })
    const withdrawnNoMedMetrics = computeCompletedCaseGovernanceMetrics(withdrawnNoMedDetail, undefined, 'zh-CN')
    expect(withdrawnNoMedMetrics.medicationClosureLabel).toBe('无需用药已撤回')
    expect(withdrawnNoMedMetrics.medicationClosureTone).toBe('warning')
  })

  it('同批拆方（共享 batchId）并存多张处方时不误报增删演进，且完整逐张展示多张处方及局部撤回入口', async () => {
    const rx1 = {
      authoredAt: '2026-12-14T14:30:00+08:00',
      authoredByName: '林医生',
      authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      batchId: 'batch-same-1',
      batchSequence: 1,
      batchTotal: 2,
      category: 'western-or-patent' as const,
      id: 'rx-batch-1',
      items: [{
        catalogItemId: 'medication-aspirin',
        courseDays: 14,
        display: '阿司匹林肠溶片',
        doseText: '100 mg',
        frequencyCode: 'QD',
        medicationRequestId: 'mr-batch-1',
        medicationRequestVersion: '1',
        quantity: 14,
        routeCode: 'PO' as const,
      }],
      number: 'CM-RX-BATCH-0001',
      status: 'dispensed' as const,
      version: 2,
      withdrawalSupported: false,
    }
    const rx2 = {
      authoredAt: '2026-12-14T14:30:00+08:00',
      authoredByName: '林医生',
      authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      batchId: 'batch-same-1',
      batchSequence: 2,
      batchTotal: 2,
      category: 'external' as const,
      id: 'rx-batch-2',
      items: [{
        catalogItemId: 'ref-external-1',
        courseDays: 7,
        display: '外延参考药品',
        doseText: '10 mg',
        frequencyCode: 'QD',
        medicationRequestId: 'mr-batch-2',
        medicationRequestVersion: '1',
        quantity: 1,
        routeCode: 'PO' as const,
      }],
      number: 'CM-RX-BATCH-0002',
      status: 'signed' as const,
      version: 1,
      withdrawalSupported: true,
    }
    const detail = doctorCompletedCaseDetailSchema.parse({
      caseId: 'case-multi-completed',
      clinicalDocuments: [],
      completedAt: '2026-12-14T14:40:00+08:00',
      encounter: { id: 'enc-multi-1', status: 'completed', versionId: '2' },
      examinationRequests: [],
      imagingRequests: [],
      pathologyRequests: [],
      laboratoryRequests: [],
      medicationConclusion: {
        prescriptions: [rx1, rx2],
        prescriptionHistory: [rx1, rx2],
      },
      patient: {
        birthDate: '1968-04-12',
        gender: 'male',
        id: 'pat-multi-1',
        identifier: 'P-MULTI-001',
        name: '林致远',
        synthetic: true,
        versionId: '1',
      },
      timeline: [],
    })

    // 1. 同批拆方并存 Rx-1 + Rx-2 归并为 1 个 cohort，演化标签为空（不误报 + 新增 / − 移除）
    const summary = resolveCompletedMedicationHistory(detail.medicationConclusion)
    expect(summary.cohorts).toHaveLength(1)
    expect(computeMedicationEvolutionTags(summary, 'zh-CN')).toEqual([])

    // 2. 治理指标聚合正确体现多张处方状态
    const metrics = computeCompletedCaseGovernanceMetrics(detail, undefined, 'zh-CN')
    expect(metrics.medicationClosureLabel).toBe('共 2 张处方 · 已发药')
    expect(metrics.medicationClosureTone).toBe('success')

    // 3. CompletedMedicationSection 逐张渲染两张处方，且仅对支持撤回的 Rx-2 展示回跳按钮
    const onOpenCorrection = vi.fn()
    render(
      <CompletedMedicationSection
        catalog={undefined}
        detail={detail}
        locale="zh-CN"
        onOpenMedicationCorrection={onOpenCorrection}
        showEvolution
      />,
    )
    expect(screen.getByText(/CM-RX-BATCH-0001/)).toBeTruthy()
    expect(screen.getByText(/CM-RX-BATCH-0002/)).toBeTruthy()
    expect(screen.getByText('阿司匹林肠溶片')).toBeTruthy()
    expect(screen.getByText('外延参考药品')).toBeTruthy()
    expect(screen.getByText('Rp 1')).toBeTruthy()
    expect(screen.getByText('Rp 2')).toBeTruthy()
    expect(screen.queryByText('1/2')).toBeNull()
    expect(screen.queryByText('2/2')).toBeNull()
    expect(screen.getByText('外延')).toBeTruthy()
    const withdrawLinks = screen.getAllByRole('button', { name: '前往撤回处方' })
    expect(withdrawLinks).toHaveLength(1)
    await userEvent.setup().click(withdrawLinks[0]!)
    expect(onOpenCorrection).toHaveBeenCalledTimes(1)

    // 4. 概览页同样按 cohorts 展示「处方 v1」（不误报 v2），并透传撤回回跳入口
    cleanup()
    const onOverviewCorrection = vi.fn()
    render(
      <CompletedCaseOverviewTab
        catalog={undefined}
        detail={detail}
        locale="zh-CN"
        metrics={metrics}
        onNavigateTab={vi.fn()}
        onOpenMedicationCorrection={onOverviewCorrection}
      />,
    )
    expect(screen.getByText('处方 v1')).toBeTruthy()
    expect(screen.queryByText('处方 v2')).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: '前往撤回处方' }))
    expect(onOverviewCorrection).toHaveBeenCalledTimes(1)
  })
})
