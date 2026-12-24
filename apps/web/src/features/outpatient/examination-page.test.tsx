// @vitest-environment jsdom
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ExaminationPage } from './examination-page.tsx'
import { examinationFixture } from './examination.test-support.ts'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'

const promptBundle = (pendingIndications?: unknown) => ({
  blockedAuditCount: 0, cards: [], evaluatedAt: '2026-11-28T10:00:00+08:00', historicalReplay: null, llmInvocationCount: 0,
  sideBySideGroups: [], subjectId: 'case-1', subjectKind: 'outpatient', ...(pendingIndications === undefined ? {} : { pendingIndications }),
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('功能检查项目与指征直接写入待签批变更，支持逐项移除与清空且不调用旧草稿或独立开立接口', async () => {
  const request = examinationFixture()
  const service = { ...request.service, id: 'examination-catalog-local' }
  const detail = doctorCaseDetailSchema.parse({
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
  const unexpectedWrites: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/examination-services')) return Response.json({ items: [{ available: true, service }] })
      if (path.includes('/clinical-prompts')) return Response.json(promptBundle())
      if (path.includes('/order-sets')) return Response.json({ items: [] })
      if (init?.method && init.method !== 'GET') unexpectedWrites.push(`${init.method} ${path}`)
      return Response.json({ items: [] })
    }),
  )
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider recorder={recorder} subjectId={detail.caseId}>
        <ExaminationPage
          detail={detail}
          locale="zh-CN"
          readOnly={false}
          active
          elementId="examination"
          actionContext={undefined}
          onSelectRequest={() => undefined}
        />
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  // 1-click check from high-frequency matrix adds directly into clinical-changeset with no modal dialog
  const matrixTile = await screen.findByRole('button', { name: service.name })
  expect(matrixTile.getAttribute('aria-pressed')).toBe('false')
  await user.click(matrixTile)
  expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

  const pending = screen.getByRole('region', { name: '待签批功能检查' })
  expect(within(pending).getByText(service.name)).toBeTruthy()
  const indicationInput = within(pending).getByRole('textbox', { name: `${service.name} 检查指征` })
  // Inline <2-char validation prevents invalid write
  await user.clear(indicationInput)
  await user.type(indicationInput, '胸{Enter}')
  expect(within(pending).getByRole('alert').textContent).toContain('检查指征至少填写 2 个字')
  // Valid inline edit commits immediately on Enter
  await user.clear(indicationInput)
  await user.type(indicationInput, '胸部不适评估{Enter}')

  expect(within(pending).getByDisplayValue('胸部不适评估')).toBeTruthy()
  expect(recorder.current?.edits.at(-1)?.[0]).toMatchObject({
    groupKind: 'investigation-batch',
    investigationKind: 'examination',
    action: 'patch',
    operations: [expect.objectContaining({
      kind: 'upsert-row',
      fieldPath: 'investigation.items',
      value: expect.objectContaining({ serviceId: service.id, indication: '胸部不适评估' }),
    })],
  })
  // Phrase micro-popover fills and commits common clinical indication
  await user.click(within(pending).getByRole('button', { name: `${service.name} 快捷指征短语` }))
  await user.click(await screen.findByRole('button', { name: '胸痛/心悸排查' }))
  expect(within(pending).getByDisplayValue('胸痛/心悸排查')).toBeTruthy()
  // 不再渲染旧两步按钮（保存草稿/独立开立）
  expect(screen.queryByRole('button', { name: '保存功能检查草稿' })).toBeNull()
  expect(screen.queryByRole('button', { name: '开立功能检查' })).toBeNull()
  expect(unexpectedWrites).toEqual([])

  await user.click(within(pending).getByRole('button', { name: `移除 ${service.name}` }))
  expect(within(pending).getByText('暂无待签批功能检查')).toBeTruthy()
  expect(recorder.current?.edits.at(-1)).toEqual([
    { groupKind: 'investigation-batch', investigationKind: 'examination', action: 'discard-group' },
  ])
  client.clear()
})

it('待签批功能检查行展示缺项待补提示（PendingIndicationLine），且助手草稿行支持采纳与丢弃', async () => {
  const request = examinationFixture()
  const service = request.service
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null, allergies: [], caseId: 'case-1',
    encounter: { id: 'encounter-1', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    examinationRequests: { draftVersion: 0, requests: [] },
  })
  const prompts: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.endsWith('/examination-services')) return Response.json({ items: [{ service, available: true }] })
    if (path.includes('/order-sets')) return Response.json({ items: [] })
    if (path.includes('/clinical-prompts')) {
      prompts.push(path)
      return Response.json(promptBundle([{ catalogItemId: service.id, messageZh: '缺项待补：先做心电图和肌钙蛋白', missingInputs: ['心电图'], orderDisplay: service.name }]))
    }
    return Response.json({ items: [] })
  }))
  const initialChangeset: ClinicalChangesetView = {
    changesetId: 'cs-case-1',
    patientId: 'patient-1',
    subjectKind: 'outpatient',
    subjectId: 'case-1',
    rev: 1,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-test',
    closedReason: null,
    createdAt: '2026-12-09T10:00:00+08:00',
    updatedAt: '2026-12-09T10:00:00+08:00',
    closedAt: null,
    groups: [{
      groupId: 'grp-exam-1',
      groupKind: 'investigation-batch',
      investigationKind: 'examination',
      orderAction: null,
      stepNo: 1,
      createdSeq: 1,
      status: 'draft',
      payload: {},
      lockedFieldPaths: [],
      agentDrafts: [{
        draftId: 'draft-exam-1',
        fieldPath: 'investigation.items[exam-agent-1]',
        kind: 'list-add',
        rowId: 'exam-agent-1',
        value: { rowId: 'exam-agent-1', serviceId: service.id, indication: '助手建议排查心律失常' },
        turnId: 'turn-1',
        proposedByActorId: 'assistant-1',
        proposedByPractitionerRoleId: null,
        proposedAt: '2026-12-09T10:00:00+08:00',
        sourceReferences: [],
        stale: false,
        staleReason: null,
        staleDetectedAt: null,
        precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
      }],
      executionBinding: 'internal-command',
      executionIdempotencyKey: null,
      attemptActorId: null,
      attemptPractitionerRoleId: null,
      leaseVersion: 0,
      reconciliationState: null,
      supersededByGroupId: null,
      directiveReceipt: null,
      error: null,
      downstreamStatus: null,
      downstreamSource: null,
      downstreamReason: null,
      returnResolution: null,
      createdAt: '2026-12-09T10:00:00+08:00',
      updatedAt: '2026-12-09T10:00:00+08:00',
    }],
  }
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider initialChangeset={initialChangeset} recorder={recorder} subjectId={detail.caseId}>
        <ExaminationPage detail={detail} locale="zh-CN" readOnly={false} active elementId="examination" actionContext={undefined} onSelectRequest={() => undefined} />
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  const pending = screen.getByRole('region', { name: '待签批功能检查' })
  expect(await within(pending).findByText(service.name)).toBeTruthy()
  expect(within(pending).getByText('助手建议排查心律失常')).toBeTruthy()

  // 采纳助手建议行后转为已采纳行，并触发缺项待补提示（PendingIndicationLine）
  await user.click(within(pending).getByRole('button', { name: '加入' }))
  expect(recorder.current?.adoptions).toHaveLength(1)
  expect(await within(pending).findByText('缺项待补：先做心电图和肌钙蛋白')).toBeTruthy()
  expect(prompts[0]).toContain(`catalogItemId=${service.id}`)
  client.clear()
})

it('只读模式下仍可查看已开具的功能检查报告，不渲染添加入口', async () => {
  const request = examinationFixture()
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null, allergies: [], caseId: 'case-readonly',
    encounter: { id: 'encounter-ro', versionId: '3', status: 'completed' },
    patient: { id: 'patient-ro', identifier: 'SYN-RO', name: '合成只读患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    examinationRequests: { draftVersion: 0, requests: [request] },
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider subjectId={detail.caseId}>
        <ExaminationPage detail={detail} locale="zh-CN" readOnly active elementId="examination" actionContext={undefined} onSelectRequest={() => undefined} />
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>,
  )
  expect(screen.queryByRole('combobox', { name: '搜索并添加功能检查' })).toBeNull()
  expect(screen.getAllByText(request.service.name).length).toBeGreaterThan(0)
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
