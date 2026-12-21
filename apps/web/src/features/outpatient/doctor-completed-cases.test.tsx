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
import { DoctorCompletedCaseLibrary } from './doctor-completed-cases.tsx'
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
    for (const [locale, label, openLabel] of [['zh-CN', zh, `查看病例 ${patient.name}`], ['en-US', en, `View case ${patient.name}`]] as const) {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      clients.push(client)
      const rendered = render(<QueryClientProvider client={client}><DoctorCompletedCaseLibrary locale={locale} navigation={null} onOpenCorrection={() => {}} session={doctorSession} /></QueryClientProvider>)
      await userEvent.setup().click(await screen.findByRole('button', { name: openLabel }))
      for (const title of ['常规十二导联心电图', '合成检验']) {
        const header = (await screen.findByText(title)).parentElement!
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
})
