// @vitest-environment jsdom
import { examinationFixture } from './examination.test-support.ts'
import type {
  ExaminationRequest,
  ImagingRequest,
  LaboratoryRequest,
  PathologyRequest,
  SessionContext,
} from '@clinmesh/contracts/his'
import { StrictMode } from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import {
  useAutoAcknowledgeOutpatientReport,
  type AutoAcknowledgeOutpatientReportTarget,
  type OutpatientInvestigationActionContext,
} from '../diagnostics/index.ts'

const session: SessionContext = {
  actor: {
    actorId: 'actor-outpatient-doctor',
    epoch: 'epoch-1',
    locationId: 'location-outpatient-doctor',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-outpatient-doctor',
    practitionerRoleId: 'practitioner-role-outpatient-doctor',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [],
  user: {
    email: 'doctor@demo.clinmesh.local',
    id: 'user-doctor-1',
    name: '合成门诊医生',
  },
}

const labRequest = (overrides: Partial<LaboratoryRequest> = {}): LaboratoryRequest => ({
  catalogItemId: 'lab-cbc',
  id: 'lab-request-1',
  indicationCode: 'clinical-evaluation',
  previousReports: [],
  report: {
    conclusion: '白细胞升高',
    diagnosticReportId: 'lab-report-1',
    diagnosticReportVersion: '1',
    issuedAt: '2026-10-10T10:00:00+08:00',
    results: [
      {
        code: '6690-2',
        display: '白细胞计数',
        interpretation: 'high',
        observationId: 'obs-wbc-1',
        referenceRange: { text: '3.5-9.5 ×10^9/L' },
        unit: { code: '10*9/L', display: '×10^9/L', system: 'http://unitsofmeasure.org' },
        value: 11.2,
      },
    ],
    revisionNumber: 1,
    specimenId: 'specimen-1',
    status: 'final',
  },
  serviceRequestId: 'sr-lab-1',
  serviceRequestVersion: '1',
  status: 'reported',
  taskId: 'task-lab-1',
  taskVersion: '1',
  version: 4,
  ...overrides,
})

const examRequest = (overrides: Partial<ExaminationRequest> = {}): ExaminationRequest => ({
  ...examinationFixture(false),
  id: 'exam-request-1',
  report: {
    ...examinationFixture(false).report!,
    diagnosticReportId: 'exam-report-1',
  },
  version: 4,
  ...overrides,
})

const imagingRequest = (overrides: Partial<ImagingRequest> = {}): ImagingRequest => ({
  id: 'img-request-1',
  indication: '胸痛排查肺部病变',
  previousReports: [],
  report: {
    diagnosticReportId: 'img-report-1',
    diagnosticReportVersion: '1',
    examinedAt: '2026-10-10T09:55:00+08:00',
    findings: '双肺纹理清晰',
    impression: '未见明显急性肺部渗出',
    issuedAt: '2026-10-10T10:05:00+08:00',
    revisionNumber: 1,
    status: 'final',
    studyId: 'study-img-1',
    technique: '后前位胸片',
  },
  service: {
    applicability: '成人胸部检查',
    bodySite: '胸部',
    code: 'CR-CHEST',
    department: '放射科',
    examCode: 'chest-radiograph',
    id: 'imaging-chest-xray',
    method: '数字化摄片',
    modality: 'DX',
    name: '胸片',
    reportSections: ['technique', 'findings', 'impression'],
    version: 1,
  },
  serviceRequestId: 'sr-img-1',
  serviceRequestVersion: '1',
  status: 'reported',
  taskId: 'task-img-1',
  taskVersion: '1',
  version: 4,
  ...overrides,
})

const pathologyRequest = (overrides: Partial<PathologyRequest> = {}): PathologyRequest => ({
  id: 'path-request-1',
  previousReports: [],
  purpose: '明确病理性质',
  report: {
    diagnosis: '纤维腺瘤',
    diagnosticReportId: 'path-report-1',
    diagnosticReportVersion: '1',
    immunohistochemistry: 'ER(+), PR(+)',
    issuedAt: '2026-10-10T10:10:00+08:00',
    microscopy: '腺体增生伴纤维间质增生',
    note: '合成病理备注',
    receivedAt: '2026-10-10T09:30:00+08:00',
    revisionNumber: 1,
    specimen: {
      procedure: {
        code: 'PROC-1',
        display: '乳腺肿物切除术',
        performedAt: '2025-05-01',
        sourceReference: 'Procedure/proc-1',
      },
      slideCount: 1,
      specimenId: 'specimen-path-1',
      stain: 'HE',
    },
    status: 'final',
    studyId: 'study-path-1',
  },
  service: {
    applicability: '乳腺既往切片会诊',
    bodySite: '乳腺',
    code: 'PATH-BREAST',
    department: '病理科',
    examCode: 'breast-slide-consultation',
    id: 'pathology-breast-slide',
    name: '乳腺切片病理会诊',
    reportSections: ['specimen', 'microscopy', 'diagnosis', 'immunohistochemistry', 'note'],
    specimenType: '既往手术切除标本的石蜡切片',
    stain: 'HE',
    version: 1,
  },
  serviceRequestId: 'sr-path-1',
  serviceRequestVersion: '1',
  sourceProcedure: {
    code: 'PROC-1',
    display: '乳腺肿物切除术',
    performedAt: '2025-05-01',
    sourceReference: 'Procedure/proc-1',
  },
  status: 'reported',
  taskId: 'task-path-1',
  taskVersion: '1',
  version: 4,
  ...overrides,
})

function Harness({
  active,
  context,
  readOnly = false,
  target,
}: {
  active: boolean
  context: OutpatientInvestigationActionContext | undefined
  readOnly?: boolean
  target: AutoAcknowledgeOutpatientReportTarget
}) {
  const state = useAutoAcknowledgeOutpatientReport({
    ...target,
    active,
    context,
    readOnly,
  })
  return (
    <div>
      <span data-testid="pending">{String(state.pending)}</span>
      {state.error !== null ? (
        <div role="alert">
          <span>{state.error instanceof Error ? state.error.message : 'failed'}</span>
          <button onClick={state.retry} type="button">重试已阅</button>
        </div>
      ) : null}
    </div>
  )
}

function makeAckResponse(requestId: string, diagnosticReportId: string, version: number) {
  return Response.json({
    auditId: `audit-${requestId}`,
    data: {
      acknowledgedAt: '2026-10-10T10:15:00+08:00',
      acknowledgedBy: session.actor.practitionerId,
      acknowledgementId: `ack-${requestId}`,
      diagnosticReportId,
      requestId,
      requestVersion: version + 1,
      status: 'acknowledged',
    },
    effects: [],
    requestId: `cmd-${requestId}`,
    warnings: [],
  })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each([
  ['laboratory', labRequest(), '/api/his/v1/laboratory-requests/lab-request-1/reports/lab-report-1/actions/acknowledge'],
  ['examination', examRequest(), '/api/his/v1/examination-requests/exam-request-1/reports/exam-report-1/actions/acknowledge'],
  ['imaging', imagingRequest(), '/api/his/v1/imaging-requests/img-request-1/reports/img-report-1/actions/acknowledge'],
  ['pathology', pathologyRequest(), '/api/his/v1/pathology-requests/path-request-1/reports/path-report-1/actions/acknowledge'],
] as const)('切换展示 %s 待阅报告后自动发送真实已阅命令并刷新病例', async (kind, request, expectedPath) => {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = new URL(String(input), 'http://synthetic.local')
    calls.push(url.pathname)
    return makeAckResponse(request.id, request.report!.diagnosticReportId, request.version)
  }))
  const onChanged = vi.fn()
  const context: OutpatientInvestigationActionContext = {
    caseId: `case-${kind}`,
    encounterId: 'encounter-1',
    onChanged,
    patientId: 'patient-1',
    patientName: '合成患者',
    session,
  }
  const target = { kind, request } as AutoAcknowledgeOutpatientReportTarget
  render(<Harness active context={context} target={target} />)

  await waitFor(() => expect(calls).toEqual([expectedPath]))
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
})

it('未激活页签、只读病例或已阅报告不触发自动已阅，切到激活后仅触发一次', async () => {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    calls.push(new URL(String(input), 'http://synthetic.local').pathname)
    return makeAckResponse('lab-request-1', 'lab-report-1', 4)
  }))
  const onChanged = vi.fn()
  const context: OutpatientInvestigationActionContext = {
    caseId: 'case-inactive',
    encounterId: 'encounter-1',
    onChanged,
    patientId: 'patient-1',
    patientName: '合成患者',
    session,
  }

  const view = render(<Harness active={false} context={context} target={{ kind: 'laboratory', request: labRequest() }} />)
  view.rerender(<Harness active context={context} readOnly target={{ kind: 'laboratory', request: labRequest() }} />)
  view.rerender(<Harness active context={context} target={{ kind: 'laboratory', request: labRequest({ status: 'acknowledged' }) }} />)
  expect(calls).toEqual([])

  view.rerender(<Harness active context={context} target={{ kind: 'laboratory', request: labRequest() }} />)
  await waitFor(() => expect(calls).toHaveLength(1))
  // 同一报告版本重复渲染不会重复提交
  view.rerender(<Harness active context={context} target={{ kind: 'laboratory', request: labRequest() }} />)
  expect(calls).toHaveLength(1)

  // 更正签发新版报告后，重新查看会针对新版自动已阅
  view.rerender(<Harness active context={context} target={{
    kind: 'laboratory',
    request: labRequest({
      report: { ...labRequest().report!, diagnosticReportId: 'lab-report-2', revisionNumber: 2 },
      version: 6,
    }),
  }} />)
  await waitFor(() => expect(calls).toHaveLength(2))
  expect(calls[1]).toContain('/reports/lab-report-2/actions/acknowledge')
})

it('后端拒绝自动已阅（如影像素材暂不可读）时不死循环，允许点击重试已阅恢复', async () => {
  let attempt = 0
  vi.stubGlobal('fetch', vi.fn(async () => {
    attempt += 1
    if (attempt === 1) {
      return Response.json(
        { error: { code: 'IMAGING_STUDY_UNAVAILABLE', message: 'The imaging study is not available' } },
        { status: 409 },
      )
    }
    return makeAckResponse('img-request-1', 'img-report-1', 4)
  }))
  const onChanged = vi.fn()
  const context: OutpatientInvestigationActionContext = {
    caseId: 'case-retry',
    encounterId: 'encounter-1',
    onChanged,
    patientId: 'patient-1',
    patientName: '合成患者',
    session,
  }

  render(<Harness active context={context} target={{ kind: 'imaging', request: imagingRequest() }} />)
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(attempt).toBe(1)

  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '重试已阅' }))
  await waitFor(() => expect(attempt).toBe(2))
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('StrictMode 双重挂载下仅发送一次自动已阅请求，失败时仍展示错误与重试按钮', async () => {
  let attempt = 0
  vi.stubGlobal('fetch', vi.fn(async () => {
    attempt += 1
    if (attempt === 1) {
      return Response.json(
        { error: { code: 'IMAGING_STUDY_UNAVAILABLE', message: 'The imaging study is not available' } },
        { status: 409 },
      )
    }
    return makeAckResponse('img-request-1', 'img-report-1', 4)
  }))
  const onChanged = vi.fn()
  const context: OutpatientInvestigationActionContext = {
    caseId: 'case-strict',
    encounterId: 'encounter-1',
    onChanged,
    patientId: 'patient-1',
    patientName: '合成患者',
    session,
  }

  render(
    <StrictMode>
      <Harness active context={context} target={{ kind: 'imaging', request: imagingRequest() }} />
    </StrictMode>,
  )
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(attempt).toBe(1)

  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '重试已阅' }))
  await waitFor(() => expect(attempt).toBe(2))
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('alert')).toBeNull()
})
