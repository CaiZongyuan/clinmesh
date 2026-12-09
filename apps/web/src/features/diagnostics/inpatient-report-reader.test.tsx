// @vitest-environment jsdom
import { examinationFixture } from '../outpatient/examination.test-support.ts'
import type { SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { StrictMode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { InpatientInvestigations } from './inpatient-investigations.tsx'

type Facts = ReturnType<typeof inpatientInvestigationsSchema.parse>

const baseSession: SessionContext = {
  actor: {
    actorId: 'actor-inpatient-doctor',
    epoch: 'epoch-1',
    locationId: 'ward-general',
    organizationId: 'organization-inpatient-medicine',
    practitionerId: 'practitioner-inpatient-doctor',
    practitionerRoleId: 'practitioner-role-inpatient-doctor',
    roleCode: 'inpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [],
  user: {
    email: 'inpatient-doctor@demo.clinmesh.local',
    id: 'user-inpatient-doctor',
    name: '合成住院医生',
  },
}

const makeAdmission = (overrides: Partial<ReturnType<typeof inpatientAdmissionSchema.parse>> = {}) =>
  inpatientAdmissionSchema.parse({
    admissionRoute: 'direct',
    admittedAt: '2026-10-10T09:00:00+08:00',
    bedId: 'bed-general-1',
    chargesFen: 0,
    depositFen: 100000,
    financialStatus: 'open',
    id: 'admission-1',
    inpatientNumber: 'ZY-admission-1',
    organizationId: 'organization-inpatient-medicine',
    patientId: 'patient-1',
    patientName: '合成住院患者',
    recordStatus: 'open',
    registeredAt: '2026-10-10T08:30:00+08:00',
    status: 'admitted',
    versionId: '1',
    wardId: 'ward-general',
    ...overrides,
  })

const makeLabRequest = (index: number) => ({
  catalogItemId: `lab-${index}`,
  id: `lab-req-${index}`,
  indicationCode: 'clinical-evaluation',
  previousReports: [],
  referenceConcept: {
    code: `LAB-${index}`,
    display: `合成检验${index}`,
    id: `ref-lab-${index}`,
    sourceLocator: 'synthetic:test',
    system: 'urn:synthetic',
    version: '1',
  },
  report: {
    conclusion: `合成检验结论${index}`,
    diagnosticReportId: `lab-rep-${index}`,
    diagnosticReportVersion: '1',
    issuedAt: '2026-10-10T10:00:00+08:00',
    results: [
      {
        code: '6690-2',
        display: `指标${index}`,
        interpretation: 'normal' as const,
        observationId: `obs-${index}`,
        referenceRange: { high: 9.5, low: 3.5, text: '3.5-9.5' },
        unit: { code: '10*9/L', display: '×10^9/L', system: 'http://unitsofmeasure.org' },
        value: 6.2,
      },
    ],
    revisionNumber: 1,
    specimenId: `spec-${index}`,
    status: 'final' as const,
  },
  serviceRequestId: `sr-lab-${index}`,
  serviceRequestVersion: '1',
  status: 'reported' as const,
  taskId: `task-lab-${index}`,
  taskVersion: '1',
  version: 2,
})

const makeExamRequests = () => [
  { ...examinationFixture(false), id: 'exam-req-1' },
  { ...examinationFixture(true), id: 'exam-req-2' },
]

const makeImagingRequest = () => ({
  id: 'img-req-1',
  indication: '胸部影像评估',
  previousReports: [],
  report: {
    diagnosticReportId: 'img-rep-1',
    diagnosticReportVersion: '1',
    examinedAt: '2026-10-10T09:50:00+08:00',
    findings: '双肺野清晰',
    impression: '未见急性活动性病变',
    issuedAt: '2026-10-10T10:10:00+08:00',
    revisionNumber: 1,
    status: 'final' as const,
    studyId: 'study-1',
    technique: '胸部 CT 平扫',
  },
  service: {
    applicability: '胸部平扫',
    bodySite: '胸部',
    code: 'CT-CHEST',
    department: '放射科',
    examCode: 'chest-ct-plain' as const,
    id: 'img-svc-1',
    method: '平扫',
    modality: 'CT' as const,
    name: '合成胸部CT',
    reportSections: ['findings', 'impression', 'technique'],
    version: 1,
  },
  serviceRequestId: 'sr-img-1',
  serviceRequestVersion: '1',
  status: 'reported' as const,
  taskId: 'task-img-1',
  taskVersion: '1',
  version: 2,
})

function setupInpatientHarness(initialFacts: Facts, options: {
  active?: boolean
  admission?: ReturnType<typeof makeAdmission>
  failRequestIds?: Set<string>
  session?: SessionContext
} = {}) {
  let facts = initialFacts
  const ackCalls: Array<{ requestId: string }> = []
  const currentSession = options.session ?? baseSession
  const currentAdmission = options.admission ?? makeAdmission()

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://synthetic.local')
    if (url.pathname.endsWith('/investigations') && (!init?.method || init.method === 'GET')) {
      return Response.json(facts)
    }
    if (url.pathname.endsWith('/investigation-catalog')) {
      return Response.json({ items: [] })
    }
    if (url.pathname.endsWith('/surgeries')) {
      return Response.json({ executions: [], requests: [] })
    }
    if (url.pathname.endsWith('/investigations/acknowledge') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { input: { requestId: string } }
      const requestId = body.input.requestId
      ackCalls.push({ requestId })
      if (options.failRequestIds?.has(requestId)) {
        return Response.json(
          { error: { code: 'IMAGING_STUDY_UNAVAILABLE', message: 'The imaging study is not available' } },
          { status: 409 },
        )
      }
      const markAck = <T extends { id: string; status: string; version: number; report?: Record<string, unknown> | undefined }>(items: T[]) =>
        items.map(item => (item.id !== requestId || item.report === undefined ? item : {
          ...item,
          report: {
            ...item.report,
            acknowledgement: {
              acknowledgedAt: '2026-10-10T10:20:00+08:00',
              acknowledgedBy: currentSession.actor.practitionerId,
              id: `ack-${requestId}`,
            },
          },
          status: 'acknowledged' as const,
          version: item.version + 1,
        }))
      facts = inpatientInvestigationsSchema.parse({
        ...facts,
        examinationRequests: markAck(facts.examinationRequests),
        imagingRequests: markAck(facts.imagingRequests),
        laboratoryRequests: markAck(facts.laboratoryRequests),
      })
      return Response.json({
        auditId: `audit-${requestId}`,
        data: facts,
        effects: [],
        requestId: `cmd-${requestId}`,
        warnings: [],
      })
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
  }))

  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
  function Wrapper({ active = options.active ?? true }: { active?: boolean }) {
    const write = useInpatientWriteIntent(currentSession, async () => {
      await client.invalidateQueries({ queryKey: ['inpatient'] })
    })
    return (
      <InpatientInvestigations
        active={active}
        admission={currentAdmission}
        locale="zh-CN"
        session={currentSession}
        write={write}
      />
    )
  }

  const rendered = render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <Wrapper />
      </QueryClientProvider>
    </StrictMode>,
  )
  return {
    ackCalls,
    getFacts: () => facts,
    rerenderActive: (active: boolean) => rendered.rerender(
      <StrictMode>
        <QueryClientProvider client={client}>
          <Wrapper active={active} />
        </QueryClientProvider>
      </StrictMode>,
    ),
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

it('住院医生切入检查检验页直接查看检验、ECG、TTE 与影像报告即自动已阅，无连续阅读弹窗且保留正文供阅读', async () => {
  const initial = inpatientInvestigationsSchema.parse({
    admissionId: 'admission-1',
    examinationRequests: makeExamRequests(),
    imagingRequests: [makeImagingRequest()],
    laboratoryRequests: [makeLabRequest(1)],
    sent: [],
  })
  const harness = setupInpatientHarness(initial)

  await waitFor(() => expect(harness.ackCalls.map(item => item.requestId)).toEqual([
    'lab-req-1',
    'exam-req-1',
    'exam-req-2',
    'img-req-1',
  ]))
  expect(screen.queryByRole('button', { name: /连续阅读/ })).toBeNull()
  expect(harness.getFacts().laboratoryRequests[0]?.status).toBe('acknowledged')
  expect(harness.getFacts().examinationRequests.every(item => item.status === 'acknowledged')).toBe(true)
  expect(harness.getFacts().imagingRequests[0]?.status).toBe('acknowledged')
  // 本次查看自动已阅后正文仍保持可见，不会在医生阅读中突然折叠
  expect(screen.getByText('合成检验结论1')).toBeTruthy()
  expect(screen.getByText(/窦性心律/)).toBeTruthy()
  expect(screen.getByText(/左室收缩功能正常/)).toBeTruthy()
  expect(screen.getByText('双肺野清晰')).toBeTruthy()
})

it('未激活页签、病区护士或已归档住院记录不触发自动已阅', async () => {
  const initial = inpatientInvestigationsSchema.parse({
    admissionId: 'admission-1',
    examinationRequests: [],
    imagingRequests: [],
    laboratoryRequests: [makeLabRequest(1)],
    sent: [],
  })

  const inactive = setupInpatientHarness(initial, { active: false })
  await screen.findByText('合成检验1')
  expect(inactive.ackCalls).toEqual([])
  inactive.rerenderActive(true)
  await waitFor(() => expect(inactive.ackCalls).toHaveLength(1))

  cleanup()
  const archived = setupInpatientHarness(initial, { admission: makeAdmission({ recordStatus: 'archived', status: 'cleared' }) })
  await screen.findByText('合成检验1')
  expect(archived.ackCalls).toEqual([])

  cleanup()
  const nurse = setupInpatientHarness(initial, {
    session: { ...baseSession, actor: { ...baseSession.actor, roleCode: 'ward-nurse' } },
  })
  await screen.findByText('合成检验1')
  expect(nurse.ackCalls).toEqual([])
})

it.each(['discharge-pending', 'departed', 'cleared'] as const)('未归档的 %s 住院报告切入查看后仍可自动已阅', async status => {
  const initial = inpatientInvestigationsSchema.parse({
    admissionId: 'admission-1',
    examinationRequests: [],
    imagingRequests: [],
    laboratoryRequests: [makeLabRequest(1)],
    sent: [],
  })
  const harness = setupInpatientHarness(initial, {
    admission: makeAdmission({ recordStatus: 'open', status }),
  })
  await waitFor(() => expect(harness.ackCalls.map(item => item.requestId)).toEqual(['lab-req-1']))
  expect(harness.getFacts().laboratoryRequests[0]?.status).toBe('acknowledged')
})

it('部分报告自动已阅失败时其余报告继续完成，并展示失败提示与重试按钮', async () => {
  const initial = inpatientInvestigationsSchema.parse({
    admissionId: 'admission-1',
    examinationRequests: [],
    imagingRequests: [makeImagingRequest()],
    laboratoryRequests: [makeLabRequest(1)],
    sent: [],
  })
  const failIds = new Set(['img-req-1'])
  const harness = setupInpatientHarness(initial, { failRequestIds: failIds })

  await waitFor(() => expect(harness.ackCalls.map(item => item.requestId)).toEqual(['lab-req-1', 'img-req-1']))
  expect(harness.getFacts().laboratoryRequests[0]?.status).toBe('acknowledged')
  expect(harness.getFacts().imagingRequests[0]?.status).toBe('reported')

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('合成胸部CT')

  failIds.clear()
  const user = userEvent.setup()
  await user.click(within(alert).getByRole('button', { name: '重试已阅' }))
  await waitFor(() => expect(harness.getFacts().imagingRequests[0]?.status).toBe('acknowledged'))
  expect(screen.queryByRole('alert')).toBeNull()
})
