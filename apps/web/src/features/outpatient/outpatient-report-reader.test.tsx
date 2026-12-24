// @vitest-environment jsdom
import { VisitReportSummary } from './visit-report-summary.tsx'
import { doctorCaseDetailSchema, type DoctorCaseDetail, type SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import '../../shell/workspace-catalogs.ts'
import { OutpatientReportReader } from './outpatient-report-reader.tsx'

vi.setConfig({ testTimeout: 15_000 })

const session: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor', organizationId: 'organization-outpatient', locationId: 'location-outpatient', roleCode: 'outpatient-doctor' },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
}
function facts(count = 3): DoctorCaseDetail {
  return doctorCaseDetailSchema.parse({ registrationNumber: null, allergies: [], caseId: 'case-1', consultation: { turns: [], version: 1 },
    encounter: { id: 'encounter-1', versionId: '1', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成报告患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: Array.from({ length: count }, (_, n) => ({
      id: `request-${n + 1}`, catalogItemId: `service-${n + 1}`, indicationCode: 'clinical-evaluation',
      referenceConcept: { id: `reference-${n + 1}`, code: `SYN-${n + 1}`, display: `合成检验${n + 1}`, system: 'urn:synthetic', version: '1', sourceLocator: 'synthetic:test' },
      previousReports: [], serviceRequestId: `service-request-${n + 1}`, serviceRequestVersion: '1', taskId: `task-${n + 1}`, taskVersion: '1', status: 'reported', version: 1,
      report: { conclusion: `合成检验结论${n + 1}`, diagnosticReportId: `report-${n + 1}`, diagnosticReportVersion: '1', issuedAt: '2026-10-10T10:00:00+08:00',
        revisionNumber: 1, specimenId: 'synthetic-specimen', status: 'final', results: [{ code: 'SYN-1', display: '合成指标', interpretation: 'high', observationId: `observation-${n + 1}`,
          referenceRange: { low: 0, high: 10, text: '0–10' }, unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' }, value: 12 }] },
    })) } })
}
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

it('DR-08 主动打开才按当前版本记查看，切换、修订与只读不代签', async () => {
  const user = userEvent.setup()
  const posts: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/context') return Response.json(session)
    const body = JSON.parse(String(init?.body))
    posts.push([url, body])
    return Response.json({ data: body.input, effects: [], warnings: [], requestId: 'req', auditId: 'audit' })
  }))
  const context = { session, caseId: 'case-1', patientId: 'patient-1', encounterId: 'encounter-1', patientName: '合成报告患者', onChanged: vi.fn() }
  const client = new QueryClient()
  const mount = (detail: DoctorCaseDetail, readOnly = false) => <QueryClientProvider client={client}>
    <OutpatientReportReader detail={detail} context={context} locale="zh-CN" readOnly={readOnly} initialId="report-1" onClose={vi.fn()} />
  </QueryClientProvider>
  const detail = facts(2)
  const view = render(mount(detail))
  const path = '/api/his/v1/encounters/encounter-1/reports/actions/view'
  await waitFor(() => expect(posts).toEqual([[path, { input: { reportId: 'report-1', version: '1' } }]]))
  const seen = { ...detail, sameVisitReportViews: [{ reportId: 'report-1', version: '1' }] }
  view.rerender(mount(seen))
  expect(screen.getAllByText('已查看待复核').length).toBeGreaterThan(0)
  expect(screen.queryByText('已复核')).toBeNull()
  const revised = facts(2)
  const request = revised.laboratoryRequests!.requests.find(item => item.id === 'request-1')!
  request.report!.diagnosticReportVersion = '2'
  revised.sameVisitReportViews = seen.sameVisitReportViews
  view.rerender(mount(revised))
  expect(screen.getAllByText('待查看')).toHaveLength(2)
  expect(posts).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验1' }))
  await waitFor(() => expect(posts.at(-1)).toEqual([path, { input: { reportId: 'report-1', version: '2' } }]))
  view.rerender(mount(revised, true))
  await user.click(screen.getByRole('button', { name: '打开报告：合成检验2' }))
  expect(posts).toHaveLength(2)
})

it('复诊摘要只显示本次最新报告并定位对应版本', async () => {
  const open = vi.fn()
  const view = render(<VisitReportSummary detail={facts(0)} locale="zh-CN" onOpen={open} />)
  expect(screen.queryByRole('region', { name: '复诊摘要' })).toBeNull()
  view.rerender(<VisitReportSummary detail={facts(1)} locale="zh-CN" onOpen={open} />)
  const summary = within(screen.getByRole('region', { name: '复诊摘要' }))
  expect(summary.getByText(/合成检验结论1/)).toBeTruthy()
  await userEvent.setup().click(summary.getByRole('button', { name: /合成检验1.*待查看/ }))
  expect(open).toHaveBeenCalledWith('laboratory', 'request-1', 'report-1')
})

it('关闭按钮锚定弹窗右上角（与共享 Dialog 一致），核对病历收进标题栏不拉满整行', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/context') return Response.json(session)
    const body = JSON.parse(String(init?.body))
    return Response.json({ data: body.input, effects: [], warnings: [], requestId: 'req', auditId: 'audit' })
  }))
  const onClose = vi.fn()
  const onReview = vi.fn()
  const context = { session, caseId: 'case-1', patientId: 'patient-1', encounterId: 'encounter-1', patientName: '合成报告患者', onChanged: vi.fn() }
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <OutpatientReportReader
        context={context}
        detail={facts(2)}
        initialId="report-1"
        locale="zh-CN"
        onClose={onClose}
        onReview={onReview}
        readOnly={false}
        summary={{
          status: 'suggested',
          previous: '',
          text: '合成检验1：12 mg/L',
          sources: [{
            name: '合成检验1',
            reportId: 'report-1',
            version: '1',
            line: '合成检验1：12 mg/L',
          }],
        }}
      />
    </QueryClientProvider>,
  )
  const closeButton = screen.getByRole('button', { name: '关闭阅读窗口' })
  expect(closeButton.className).toContain('absolute')
  expect(closeButton.className).toContain('top-3')
  expect(closeButton.className).toContain('right-3')
  expect(closeButton.closest('[data-slot="dialog-header"]')).toBeNull()

  const reviewButton = screen.getByRole('button', { name: '核对病历' })
  expect(reviewButton.closest('[data-slot="dialog-header"]')).not.toBeNull()
  await userEvent.setup().click(reviewButton)
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onReview).toHaveBeenCalledTimes(1)
})
