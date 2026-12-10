// @vitest-environment jsdom
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ExaminationPage } from './examination-page.tsx'
import { examinationFixture } from './examination.test-support.ts'

const promptBundle = (pendingIndications?: unknown) => ({
  blockedAuditCount: 0, cards: [], evaluatedAt: '2026-11-28T10:00:00+08:00', historicalReplay: null, llmInvocationCount: 0,
  sideBySideGroups: [], subjectId: 'case-1', subjectKind: 'outpatient', ...(pendingIndications === undefined ? {} : { pendingIndications }),
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('删除功能检查草稿须预览具体患者、项目和指征，保留不写入且确认后才删除', async () => {
  const request = examinationFixture()
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null,
    allergies: [],
    caseId: 'case-delete',
    encounter: { id: 'encounter-delete', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-delete', identifier: 'SYN-DELETE', name: '合成删除患者', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'case-task',
    taskVersion: '1',
    examinationRequests: {
      draftVersion: 2,
      requests: [],
      draft: { service: request.service, indication: '胸部不适评估' },
    },
  })
  const writes: RequestInit[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/examination-services'))
        return Response.json({ items: [{ service: request.service, available: true }] })
      if (path.includes('/clinical-prompts')) return Response.json(promptBundle())
      writes.push(init!)
      return Response.json({
        auditId: 'audit-delete',
        requestId: 'command-delete',
        effects: [],
        warnings: [],
        data: { caseId: detail.caseId, draftVersion: 3 },
      })
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ExaminationPage
        detail={detail}
        locale="zh-CN"
        readOnly={false}
        active
        elementId="examination"
        actionContext={undefined}
        onSelectRequest={() => undefined}
      />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '删除草稿' }))
  const dialog = await screen.findByRole('dialog', { name: '删除功能检查草稿' })
  expect(dialog.textContent).toContain('合成删除患者')
  expect(dialog.textContent).toContain(request.service.name)
  expect(dialog.textContent).toContain('胸部不适评估')
  await user.click(screen.getByRole('button', { name: '保留草稿' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除功能检查草稿' })).toBeNull())
  expect(writes).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: '删除草稿' }))
  await user.click(screen.getByRole('button', { name: '确认删除草稿' }))
  await vi.waitFor(() => expect(writes).toHaveLength(1))
  expect(writes[0]!.method).toBe('DELETE')
  expect(JSON.parse(String(writes[0]!.body))).toEqual({
    expectedVersions: { 'Encounter/encounter-delete': '3' },
    input: { expectedDraftVersion: 2 },
  })
  client.clear()
})

it('功能检查目录与指征保存为当前就诊草稿，开立使用最新草稿及Encounter版本', async () => {
  const request = examinationFixture(),
    service = request.service
  let detail = doctorCaseDetailSchema.parse({
    registrationNumber: null,
    allergies: [],
    caseId: 'case-1',
    encounter: { id: 'encounter-1', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'case-task',
    taskVersion: '1',
    examinationRequests: { draftVersion: 0, requests: [] },
  })
  const writes: { path: string; body: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/examination-services')) return Response.json({ items: [{ available: true, service }] })
      if (path.includes('/clinical-prompts')) return Response.json(promptBundle())
      const body = JSON.parse(String(init?.body))
      writes.push({ path, body })
      if (path.endsWith('/draft')) {
        detail = {
          ...detail,
          examinationRequests: { draftVersion: 1, requests: [], draft: { service, indication: body.input.indication } },
        }
        return Response.json({
          auditId: 'audit-save',
          requestId: 'command-save',
          effects: [],
          warnings: [],
          data: { caseId: detail.caseId, draftVersion: 1 },
        })
      }
      if (path.endsWith('/actions/issue'))
        return Response.json({
          auditId: 'audit-issue',
          requestId: 'command-issue',
          effects: [],
          warnings: [],
          data: {
            caseId: detail.caseId,
            draftVersion: 2,
            request: { ...request, status: 'issued', report: undefined },
          },
        })
      throw new Error(`Unexpected ${path}`)
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const props = () => (
    <QueryClientProvider client={client}>
      <ExaminationPage
        detail={detail}
        locale="zh-CN"
        readOnly={false}
        active
        elementId="examination"
        actionContext={undefined}
        onSelectRequest={() => undefined}
      />
    </QueryClientProvider>
  )
  const view = render(props()),
    user = userEvent.setup()
  await user.click(await screen.findByRole('combobox', { name: '功能检查项目' }))
  await user.click(await screen.findByRole('option', { name: service.name }))
  await user.type(screen.getByLabelText('检查指征'), '胸部不适评估')
  await user.click(screen.getByRole('button', { name: '保存功能检查草稿' }))
  await vi.waitFor(() => expect(writes).toHaveLength(1))
  view.rerender(props())
  const issueExamBtn = await screen.findByRole('button', { name: '开立功能检查' })
  expect(issueExamBtn.getAttribute('data-agent-confirm')).toBe('开立功能检查')
  await user.click(issueExamBtn)
  await vi.waitFor(() => expect(writes).toHaveLength(2))
  expect(writes[0]!.body).toEqual({
    expectedVersions: { 'Encounter/encounter-1': '3' },
    input: { serviceId: service.id, indication: '胸部不适评估', expectedDraftVersion: 0 },
  })
  expect(writes[1]!.body).toEqual({
    expectedVersions: { 'Encounter/encounter-1': '3' },
    input: { expectedDraftVersion: 1 },
  })
  client.clear()
})

it('开立遇无指征黄牌时以需要／已查到／判断显示，填写 Clinical Override 后重试开立成功', async () => {
  const request = examinationFixture()
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null, allergies: [], caseId: 'case-1',
    encounter: { id: 'encounter-1', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    examinationRequests: { draftVersion: 1, requests: [], draft: { service: request.service, indication: '胸部不适评估' } },
  })
  const issues: { body: { input: Record<string, unknown> } }[] = []
  const prompts: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/examination-services')) return Response.json({ items: [{ service: request.service, available: true }] })
    if (path.includes('/clinical-prompts')) {
      prompts.push(path)
      return Response.json(promptBundle([{ catalogItemId: request.service.id, messageZh: '缺项待补：先做心电图和肌钙蛋白', missingInputs: ['心电图'], orderDisplay: request.service.name }]))
    }
    const body = JSON.parse(String(init?.body))
    issues.push({ body })
    if (body.input.clinicalOverride === undefined) {
      return Response.json({ error: { code: 'CLINICAL_QUALITY_ALERT', message: '缺乏明确临床适应症', clinicalQuality: {
        evaluatedAt: '2026-11-28T10:00:00+08:00', gate: 'outpatient-completion', status: 'alert', redLines: [],
        alerts: [{ code: 'INVESTIGATION_WITHOUT_INDICATION', tier: 'alert', message: '缺乏明确临床适应症', evidence: [],
          basis: { needZh: '心肌缺血客观依据', foundZh: '心电图正常', judgementZh: '无常规适应证' } }],
      } } }, { status: 409 })
    }
    return Response.json({ auditId: 'a', requestId: 'c', effects: [], warnings: [], data: { caseId: 'case-1', draftVersion: 2, request: { ...request, status: 'issued', report: undefined } } })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(<QueryClientProvider client={client}>
    <ExaminationPage detail={detail} locale="zh-CN" readOnly={false} active elementId="examination" actionContext={undefined} onSelectRequest={() => undefined} />
  </QueryClientProvider>)
  const user = userEvent.setup()
  expect(await screen.findByText('缺项待补：先做心电图和肌钙蛋白')).toBeTruthy()
  expect(prompts[0]).toContain(`catalogItemId=${request.service.id}`)
  await user.click(screen.getByRole('button', { name: '开立功能检查' }))
  const banner = await screen.findByRole('region', { name: '临床质控警示' })
  expect(banner.textContent).toContain('心肌缺血客观依据')
  expect(banner.textContent).not.toContain('INVESTIGATION_WITHOUT_INDICATION')
  expect(screen.queryByRole('alert')).toBeNull()
  await user.click(screen.getByLabelText('受控越权原因'))
  await user.click(await screen.findByRole('option', { name: '患者或家属知情拒绝相关检查/用药' }))
  await user.type(screen.getByLabelText('医学说明（至少 4 字）'), '患者焦虑并强烈要求排外')
  await user.click(screen.getByRole('button', { name: '登记说明并重新提交' }))
  await vi.waitFor(() => expect(issues).toHaveLength(2))
  expect(issues[1]!.body.input).toEqual({
    expectedDraftVersion: 1,
    clinicalOverride: { acknowledgedAlerts: ['INVESTIGATION_WITHOUT_INDICATION'], note: '患者焦虑并强烈要求排外', reasonCode: 'patient-informed-refusal' },
  })
  client.clear()
})

it('功能检查视图接受 corrected 报告并沿用既往报告修订链展示，不新增状态标签', async () => {
  const baseRequest = examinationFixture()
  const v1Report = baseRequest.report!
  const v2Report = {
    ...v1Report,
    diagnosticReportId: 'exam-report-2',
    impression: '更正后功能检查结论：窦性心律。',
    revisionNumber: 2,
    revisionOfDiagnosticReportId: v1Report.diagnosticReportId,
    revisionReason: '复核波形后更正心室率',
    status: 'corrected' as const,
  }
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null,
    allergies: [],
    caseId: 'case-exam-corrected',
    encounter: { id: 'encounter-exam-corrected', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-exam-corrected', identifier: 'SYN-EC', name: '合成更正患者', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'case-task',
    taskVersion: '1',
    examinationRequests: {
      draftVersion: 1,
      requests: [{
        ...baseRequest,
        previousReports: [v1Report],
        report: v2Report,
      }],
    },
  })
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.endsWith('/examination-services')) {
      return Response.json({ items: [{ service: baseRequest.service, available: true }] })
    }
    return Response.json(promptBundle())
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ExaminationPage
        detail={detail}
        locale="zh-CN"
        readOnly={false}
        active
        elementId="examination"
        actionContext={undefined}
        onSelectRequest={() => undefined}
      />
    </QueryClientProvider>,
  )
  expect(screen.getByText('更正后功能检查结论：窦性心律。')).toBeDefined()
  expect(screen.getByText(/复核波形后更正心室率/)).toBeDefined()
  expect(screen.getByText('历史报告 · 1')).toBeDefined()
  expect(screen.queryByText('corrected')).toBeNull()
  client.clear()
})
