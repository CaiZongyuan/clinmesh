// @vitest-environment jsdom
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import {
  cancelLaboratoryRequestRequestSchema,
  doctorCaseDetailSchema,
  laboratoryRequestActionResponseSchema,
  laboratoryRequestSchema,
  retryLaboratoryResultGenerationRequestSchema,
  type CaseLaboratoryCatalogSearch,
  type DoctorCaseDetail,
  type LaboratoryReport,
  type LaboratoryRequest,
  type SessionContext,
} from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { cleanup, render as renderView, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockChangesetGroup, createMockChangesetRouter } from '../../shell/role-workspaces.fixture.ts'
import { getDoctorCase } from '../../shell/api-client.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { LaboratoryPage } from './laboratory-page.tsx'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'

const service: CaseLaboratoryCatalogSearch['items'][number] = {
  allowedIndicationCodes: ['clinical-evaluation'],
  componentServiceIds: [],
  doctorOrderable: true,
  executingDepartmentId: 'laboratory',
  id: 'synthetic-laboratory-service',
  localCode: 'SYN-LAB',
  nameEn: 'Synthetic laboratory test',
  nameZh: '合成检验项目',
  priceFen: 2500,
  outpatientBilling: {
    id: 'synthetic-price',
    version: 1,
    priceFen: 2500,
    currency: 'CNY',
    unit: '项目',
    source: 'synthetic-outpatient-investigation-2026-10-26-v1',
    effectiveOn: '2026-08-24',
  },
  referenceConcept: {
    id: 'synthetic-reference',
    code: 'SYN-1',
    display: '合成检验项目',
    system: 'urn:synthetic:laboratory',
    version: '1',
    sourceLocator: 'synthetic:test',
  },
  referenceReleaseId: 'synthetic-release',
  reportDefinition: {
    conclusionTemplate: '合成检验结果。',
    results: [{
      referenceConcept: {
        id: 'synthetic-reference',
        code: 'SYN-1',
        display: '合成指标',
        system: 'urn:synthetic:laboratory',
        version: '1',
        sourceLocator: 'synthetic:test',
      },
      alternateCodings: [],
      referenceRange: { low: 0, high: 10, text: '0–10' },
      unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' },
      valueType: 'quantity',
    }],
  },
  specimen: { code: 'blood', display: '静脉血' },
  serviceKind: 'laboratory',
  tatMinutes: 180,
  version: 1,
}

const detail: DoctorCaseDetail = {
  registrationNumber: null,
  allergies: [],
  caseId: 'synthetic-case',
  consultation: { turns: [], version: 1 },
  encounter: { id: 'synthetic-encounter', versionId: '1' },
  laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
  patient: { id: 'synthetic-patient', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
  presentation: null,
  priorFacts: [],
  status: 'first-visit',
  taskId: 'synthetic-task',
  taskVersion: '1',
}

function report(conclusion: string, id: string): LaboratoryReport {
  return {
    conclusion,
    diagnosticReportId: id,
    diagnosticReportVersion: '1',
    issuedAt: '2026-10-10T10:00:00+08:00',
    revisionNumber: 1,
    specimenId: 'synthetic-specimen',
    status: 'final',
    results: [{
      code: 'SYN-1',
      display: '合成指标',
      interpretation: 'high',
      observationId: `observation-${id}`,
      referenceRange: { low: 0, high: 10, text: '0–10' },
      unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' },
      value: 12,
    }],
  }
}

function request(id: string, name: string, conclusion: string): LaboratoryRequest {
  return {
    catalogItemId: service.id,
    id,
    indicationCode: 'clinical-evaluation',
    laboratoryService: { ...service, nameZh: name },
    previousReports: [],
    report: report(conclusion, `report-${id}`),
    serviceRequestId: `service-request-${id}`,
    serviceRequestVersion: '1',
    status: 'reported',
    taskId: `task-${id}`,
    taskVersion: '1',
    version: 1,
  }
}

function props(overrides: Partial<ComponentProps<typeof LaboratoryPage>> = {}): ComponentProps<typeof LaboratoryPage> {
  return {
    actions: {
      correct: { allowed: false, error: null, onSubmit: vi.fn(), pending: false },
      deleteDraft: { error: null, onSubmit: vi.fn(), pending: false },
      issue: { error: null, onSubmit: vi.fn(), pending: false },
      save: { error: null, onSubmit: vi.fn(), pending: false },
    },
    catalogError: null,
    catalogPending: false,
    detail,
    elementId: 'laboratory',
    indicationCode: '',
    issueLegacyOrderError: null,
    issueLegacyOrderPending: false,
    laboratoryCatalog: [],
    laboratoryItemId: '',
    locale: 'zh-CN',
    messages: getWorkspaceMessages('zh-CN'),
    onIndicationChange: vi.fn(),
    onIssueLegacyOrder: vi.fn(),
    onLaboratoryItemChange: vi.fn(),
    readOnly: false,
    referenceSearch: {
      data: { items: [service], page: 1, pageSize: 20, total: 1 },
      error: null,
      isError: false,
      isFetching: false,
      isPending: false,
      onSearch: vi.fn(),
    },
    showCorrection: false,
    ...overrides,
  }
}

function render(
  element: Parameters<typeof renderView>[0],
  options?: {
    initialChangeset?: ClinicalChangesetView | null
    recorder?: { current: OutpatientChangesetTestRecorder | null }
  },
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (node: Parameters<typeof renderView>[0]) => (
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider
        initialChangeset={options?.initialChangeset ?? null}
        recorder={options?.recorder}
        subjectId={detail.caseId}
      >
        {node}
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>
  )
  const view = renderView(wrap(element))
  return { ...view, rerender: (next: Parameters<typeof renderView>[0]) => view.rerender(wrap(next)), client }
}

const session: SessionContext = {
  actor: {
    actorId: 'synthetic-doctor',
    workspaceId: 'synthetic-workspace',
    epoch: 'synthetic-epoch',
    scenarioRunId: 'synthetic-run',
    practitionerRoleId: 'synthetic-role',
    practitionerId: 'synthetic-practitioner',
    organizationId: 'synthetic-organization',
    locationId: 'synthetic-location',
    roleCode: 'outpatient-doctor',
  },
  user: { id: 'synthetic-account', name: '合成医生', email: 'synthetic-doctor@example.test' },
  availableRoles: [],
}

function recoveryApi(initial: LaboratoryRequest, pauseResponse = false) {
  const initialDetail = doctorCaseDetailSchema.parse({
    ...detail,
    encounter: { ...detail.encounter, status: 'in-progress' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [initial] },
  })
  let current = initialDetail
  let releaseResponse = () => {}
  const responseBarrier = new Promise<void>(resolve => { releaseResponse = resolve })
  const posts: { action: 'cancel' | 'retry'; body: unknown; key: string | null }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname
    if (path === '/api/auth/context') return Response.json(session)
    if (path === `/api/his/v1/doctor/cases/${detail.caseId}`) return Response.json(current)
    if (init?.method === 'POST' && [
      `/api/his/v1/laboratory-requests/${initial.id}/actions/cancel`,
      `/api/his/v1/laboratory-requests/${initial.id}/actions/retry-generation`,
    ].includes(path)) {
      const action = path.endsWith('/cancel') ? 'cancel' : 'retry'
      const body = (action === 'cancel' ? cancelLaboratoryRequestRequestSchema : retryLaboratoryResultGenerationRequestSchema).parse(JSON.parse(String(init.body)))
      posts.push({ action, body, key: new Headers(init.headers).get('idempotency-key') })
      if (pauseResponse) await responseBarrier
      const updated = laboratoryRequestSchema.parse({
        ...initial,
        generationError: undefined,
        status: action === 'cancel' ? 'cancelled' : 'in-progress',
        version: 2,
        taskVersion: '2',
        serviceRequestVersion: action === 'cancel' ? '2' : '1',
      })
      current = doctorCaseDetailSchema.parse({
        ...current,
        laboratoryRequests: { ...current.laboratoryRequests, requests: [updated] },
      })
      return Response.json(laboratoryRequestActionResponseSchema.parse({
        auditId: 'synthetic-action-audit',
        requestId: 'synthetic-action-command',
        warnings: [],
        effects: [
          { kind: 'updated', reference: `Task/${initial.taskId}`, versionId: '2' },
          ...(action === 'cancel' ? [{ kind: 'updated', reference: `ServiceRequest/${initial.serviceRequestId}`, versionId: '2' }] : []),
        ],
        data: { request: updated },
      }))
    }
    return Response.json({ items: [], cards: [], packs: [] })
  }))
  return { initialDetail, posts, facts: () => current, releaseResponse }
}

function renderRecovery(api: ReturnType<typeof recoveryApi>, overrides: Partial<ComponentProps<typeof LaboratoryPage>> = {}) {
  function Harness() {
    const query = useQuery({ queryKey: ['doctor-case', detail.caseId], queryFn: () => getDoctorCase(detail.caseId), initialData: api.initialDetail })
    return (
      <LaboratoryPage
        {...props({
          ...overrides,
          detail: query.data,
          actionContext: {
            session,
            caseId: detail.caseId,
            patientId: detail.patient.id,
            encounterId: detail.encounter.id,
            patientName: detail.patient.name,
            onChanged: () => query.refetch(),
          },
        })}
      />
    )
  }
  return render(<Harness />)
}

beforeEach(() => {
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], cards: [], packs: [] })))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('outpatient single-track laboratory workspace', () => {
  it('保存失败在当前检验弹窗明确提示，保留项目及适应证并允许原输入重试', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<LaboratoryPage {...props()} />, { recorder })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '添加检验' }))
    const dialog = within(screen.getByRole('dialog', { name: '选择检验项目' }))
    await user.click(dialog.getByRole('button', { name: `选择 ${service.nameZh} SYN-1` }))
    recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await user.click(dialog.getByRole('button', { name: '加入检验' }))
    expect(await dialog.findByRole('alert')).toBeTruthy()
    expect(dialog.getByRole('button', { name: '加入检验' })).toHaveProperty('disabled', false)
    expect(recorder.current!.getChangeset()).toBeNull()
    await user.click(dialog.getByRole('button', { name: '加入检验' }))
    await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([expect.objectContaining({ catalogItemId: service.id, indicationCode: 'clinical-evaluation' })]))
  })

  it('continuously adds laboratory tests into clinical-changeset without writing sessionStorage or calling legacy confirm/draft endpoints, and enforces the 8-item cap', async () => {
    const services = Array.from({ length: 9 }, (_, index) => ({
      ...service,
      id: `lab-${index}`,
      nameZh: `合成检验${index}`,
    }))
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const page = props({ referenceSearch: { ...props().referenceSearch, data: { items: services, page: 1, pageSize: 20, total: 9 } } })
    render(<LaboratoryPage {...page} />, { recorder })
    const user = userEvent.setup()

    expect(document.querySelector('[data-agent-catalog="laboratory"]')).toBeNull()
    await user.click(screen.getByRole('button', { name: '添加检验' }))
    const composer = within(screen.getByRole('dialog', { name: '选择检验项目' }))
    for (const item of services) {
      await user.click(composer.getByRole('button', { name: `选择 ${item.nameZh} SYN-1` }))
      await user.click(composer.getByRole('button', { name: '加入检验' }))
    }
    await user.click(composer.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    expect(screen.getByText('最多保留 8 项，请先签批或移除项目。')).toBeTruthy()
    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    expect(pending.getByText('合成检验0')).toBeTruthy()
    expect(pending.queryByText('合成检验8')).toBeNull()
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(8)
    expect(Object.keys(sessionStorage)).toEqual([])
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    expect(page.actions.issue.onSubmit).not.toHaveBeenCalled()

    await user.click(pending.getByRole('button', { name: '清空待签批' }))
    expect(recorder.current?.edits.at(-1)).toEqual([
      { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'discard-group' },
    ])
  })

  it.each(['adopted', 'agent'] as const)('recovers laboratory names and prices beyond page one after reload (%s)', async source => {
    const pages: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/reference-catalogs/laboratory')) {
        const page = Number(url.searchParams.get('page'))
        pages.push(page)
        return Response.json({ items: page === 1 ? Array.from({ length: 20 }, (_, index) => ({ ...service, id: `other-${index}` })) : [service], page, pageSize: 20, total: 21 })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const row = { rowId: 'lab-restored', catalogItemId: service.id, indicationCode: 'clinical-evaluation' }
    const group = createMockChangesetGroup({ groupKind: 'investigation-batch', investigationKind: 'laboratory', payload: { items: source === 'adopted' ? [row] : [] } })
    if (source === 'agent') group.agentDrafts.push({ draftId: 'draft-lab-restored', fieldPath: 'investigation.items', rowId: row.rowId, kind: 'list-add', value: row, turnId: 'turn-restored', proposedByActorId: 'agent-test', proposedByPractitionerRoleId: null, proposedAt: group.createdAt, sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed', cdsEvaluated: false, checkedAt: group.createdAt, issues: [] } })
    const router = createMockChangesetRouter({ initialBySubject: { [detail.caseId]: [group] } })
    render(<LaboratoryPage {...props({ referenceSearch: { data: undefined, error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn() } })} />, { initialChangeset: router.getChangeset(detail.caseId) })
    await waitFor(() => expect(screen.getByText(service.nameZh)).toBeTruthy())
    expect(pages).toEqual([1, 2])
    expect(screen.getByText(/25[.]00/)).toBeTruthy()
  })

  it('keeps service facts and outpatient price inside the composer and supports catalog pagination/retry', async () => {
    const page = props()
    const firstSearch = { ...page.referenceSearch, data: { items: [service], page: 1, pageSize: 1, total: 2 } }
    const { rerender } = render(<LaboratoryPage {...page} referenceSearch={firstSearch} />)
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: '添加检验' }))
    const dialog = within(screen.getByRole('dialog', { name: '选择检验项目' }))
    await user.click(dialog.getByRole('button', { name: '选择 合成检验项目 SYN-1' }))
    const priceLabel = dialog.getByText('门诊价格', { exact: true })
    expect(priceLabel.tagName).toBe('DT')
    const facts = within(priceLabel.closest('dl')!)
    expect(facts.getByText('静脉血')).toBeTruthy()
    expect(facts.getByText('1 项指标')).toBeTruthy()
    expect(facts.getByText('180 分钟')).toBeTruthy()
    expect(facts.getByText('¥25.00 / 项目 × 1')).toBeTruthy()

    expect(dialog.getByRole('button', { name: '上一页' }).hasAttribute('disabled')).toBe(true)
    await user.click(dialog.getByRole('button', { name: '下一页' }))
    expect(page.referenceSearch.onSearch).toHaveBeenLastCalledWith('', 2)

    rerender(<LaboratoryPage {...page} referenceSearch={{ ...firstSearch, error: new Error('synthetic catalog failure'), isError: true }} />)
    expect(dialog.getByRole('alert').textContent).toContain('无法加载本院检验目录')
    await user.click(dialog.getByRole('button', { name: '重试' }))
    expect(page.referenceSearch.onSearch).toHaveBeenLastCalledWith('', 2)
  })

  it('displays assistant list-add laboratory draft rows with adopt/dismiss and section adopt-all controls', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const initialChangeset: ClinicalChangesetView = {
      changesetId: 'cs-synthetic-case',
      patientId: 'synthetic-patient',
      subjectKind: 'outpatient',
      subjectId: 'synthetic-case',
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
        groupId: 'grp-lab-1',
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        orderAction: null,
        stepNo: 1,
        createdSeq: 1,
        status: 'draft',
        payload: {},
        lockedFieldPaths: [],
        agentDrafts: [{
          draftId: 'draft-lab-1',
          fieldPath: 'investigation.items[lab-agent-1]',
          kind: 'list-add',
          rowId: 'lab-agent-1',
          value: { rowId: 'lab-agent-1', catalogItemId: service.id, indicationCode: 'clinical-evaluation' },
          turnId: 'turn-lab-1',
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
    render(<LaboratoryPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()

    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    expect(pending.getByText('合成检验项目')).toBeTruthy()
    expect(pending.queryByText(/助手建议/)).toBeNull()
    await user.click(pending.getByRole('button', { name: '全部采纳' }))
    expect(recorder.current?.adoptions).toEqual([{ scope: 'section', groupId: 'grp-lab-1' }])
  })

  it.each(['zh-CN', 'en-US'] as const)('lets a doctor cancel incompatible truth without offering a retry in %s', async locale => {
    const failed: LaboratoryRequest = {
      ...request('failed', '不兼容合成检验', ''),
      status: 'generation-failed',
      generationError: { code: 'INVESTIGATION_TRUTH_INCOMPATIBLE', message: 'Synthetic truth unit mismatch' },
    }
    delete failed.report
    const api = recoveryApi(failed)
    renderRecovery(api, { locale, messages: getWorkspaceMessages(locale) })
    expect(screen.getByText(locale === 'zh-CN'
      ? '该病例的合成检验真值与申请的结果定义或单位不兼容，无法生成结果。请取消此申请。'
      : 'This case’s synthetic laboratory truth is incompatible with the requested result definition or unit. Cancel this request.')).toBeTruthy()
    const title = locale === 'zh-CN' ? '不兼容合成检验' : service.nameEn
    expect(screen.getByRole('checkbox', { name: locale === 'zh-CN' ? `选择重试：${title}` : `Select retry: ${title}` }).getAttribute('aria-disabled')).toBe('true')
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox', { name: locale === 'zh-CN' ? `选择取消：${title}` : `Select cancellation: ${title}` }))
    await user.click(screen.getByRole('button', { name: locale === 'zh-CN' ? '集中取消申请' : 'Cancel selected requests' }))
    const confirmation = within(screen.getByRole('dialog', { name: locale === 'zh-CN' ? '集中取消申请核对' : 'Review request cancellations' }))
    expect(confirmation.getByText(locale === 'zh-CN' ? '未取得结果 · 取消原因：不再需要' : /Reason: no longer needed/)).toBeTruthy()
    expect(api.posts).toHaveLength(0)
    await user.click(confirmation.getByRole('button', { name: locale === 'zh-CN' ? '确认取消申请' : 'Confirm cancellations' }))
    await waitFor(() => expect(screen.getByRole('region', { name: locale === 'zh-CN' ? '取消申请逐项结果' : 'Cancellation results' }).textContent).toContain(locale === 'zh-CN' ? '本次办理已结束 · 成功 1/1' : 'Succeeded 1/1'))
    expect(api.posts).toEqual([{
      action: 'cancel',
      key: expect.any(String),
      body: {
        expectedVersions: { 'ServiceRequest/service-request-failed': '1', 'Task/task-failed': '1' },
        input: { expectedRequestVersion: 1, reasonCode: 'no-longer-needed' },
      },
    }])
  })

  it.each(['INVESTIGATION_OUTPUT_INVALID', 'AI_TIMEOUT', 'AI_REQUEST_FAILED', 'INVESTIGATION_UNSUPPORTED'])(
    'offers cancellation alongside retry for %s',
    async (code) => {
      const failed: LaboratoryRequest = {
        ...request('failed', '失败合成检验', ''),
        status: 'generation-failed',
        generationError: { code, message: 'Synthetic failure' },
      }
      delete failed.report
      const api = recoveryApi(failed)
      const user = userEvent.setup()
      renderRecovery(api)
      const unsupported = code === 'INVESTIGATION_UNSUPPORTED'
      const label = unsupported ? '取消' : '重试'
      expect(screen.getByRole('checkbox', { name: '选择重试：失败合成检验' }).getAttribute('aria-disabled') === 'true').toBe(unsupported)
      await user.click(screen.getByRole('checkbox', { name: `选择${label}：失败合成检验` }))
      await user.click(screen.getByRole('button', { name: `集中${label}申请` }))
      await user.click(within(screen.getByRole('dialog', { name: `集中${label}申请核对` })).getByRole('button', { name: `确认${label}申请` }))
      await waitFor(() => expect(screen.getByRole('region', { name: `${label}申请逐项结果` }).textContent).toContain('本次办理已结束 · 成功 1/1'))
    },
  )

  it('switches selected reports, filters abnormal indicators, and opens historical reports when targeted', async () => {
    const first = request('first', '合成第一项', '第一份结论')
    first.previousReports = [report('历史结论', 'historical-report')]
    first.report = {
      ...report('第一份结论', 'report-first'),
      revisionNumber: 2,
      revisionOfDiagnosticReportId: 'historical-report',
      revisionReason: '更正合成指标',
      results: [
        ...report('第一份结论', 'report-first').results,
        {
          code: 'SYN-2',
          display: '合成正常指标',
          interpretation: 'normal',
          observationId: 'normal-observation',
          referenceRange: { low: 0, high: 10, text: '0–10' },
          unit: { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' },
          value: 5,
        },
      ],
    }
    const page = props({
      detail: {
        ...detail,
        laboratoryRequests: {
          draftVersion: 0,
          reportingSupported: true,
          requests: [first, request('second', '合成第二项', '第二份结论')],
        },
      },
    })
    const { rerender } = render(<LaboratoryPage {...page} />)
    const user = userEvent.setup()

    expect(screen.getByText('第一份结论')).toBeTruthy()
    expect(screen.getByText('合成正常指标')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /仅异常/ }))
    expect(screen.queryByText('合成正常指标')).toBeNull()
    expect(screen.getAllByText('12').length).toBeGreaterThan(0)
    await user.click(screen.getByRole('button', { name: '全部指标' }))
    expect(screen.getByText('合成正常指标')).toBeTruthy()

    const history = screen.getByText(page.messages.laboratoryReportHistory).closest('details')
    expect(history?.open).toBe(false)
    rerender(<LaboratoryPage {...page} selectedReportId="historical-report" />)
    expect(history?.open).toBe(true)

    await user.click(screen.getByRole('button', { name: /合成第二项/ }))
    expect(screen.getByText('第二份结论')).toBeTruthy()
  })

  it('keeps read-only requests readable without exposing catalog or add controls and shows localized empty states', () => {
    const { unmount } = render(
      <LaboratoryPage
        {...props({
          readOnly: true,
          detail: {
            ...detail,
            laboratoryRequests: {
              draftVersion: 0,
              reportingSupported: true,
              requests: [request('first', '合成第一项', '第一份结论')],
            },
          },
        })}
      />,
    )
    expect(screen.getByText('第一份结论')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '添加检验' })).toBeNull()
    unmount()

    const en = props({ locale: 'en-US', messages: getWorkspaceMessages('en-US') })
    render(<LaboratoryPage {...en} />)
    expect(screen.getByText('No laboratory item selected')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add laboratory item' })).toBeTruthy()
  })
})
