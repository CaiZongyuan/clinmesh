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
import { useState, type ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockChangesetGroup, createMockChangesetRouter } from '../../shell/role-workspaces.fixture.ts'
import { getDoctorCase } from '../../shell/api-client.ts'
import { getWorkspaceMessages } from '../../shell/workspace-catalogs.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InvestigationOverview } from './investigation-overview.tsx'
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
function renderRecovery(api: ReturnType<typeof recoveryApi>, { locale = 'zh-CN', readOnly = false }: { locale?: WorkspaceLocale; readOnly?: boolean } = {}) {
  function Harness() {
    const query = useQuery({ queryKey: ['doctor-case', detail.caseId], queryFn: () => getDoctorCase(detail.caseId), initialData: api.initialDetail })
    return <InvestigationOverview context={{
      session, caseId: detail.caseId, patientId: detail.patient.id, encounterId: detail.encounter.id,
      patientName: detail.patient.name, onChanged: () => query.refetch(),
    }} detail={query.data} locale={locale} onRead={() => undefined} readOnly={readOnly} />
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
  it('保存失败在行内明确提示并保留目录可选，重试后写入待签批变更且全程无弹窗', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<LaboratoryPage {...props()} />, { recorder })
    const user = userEvent.setup()

    recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await user.click(screen.getByRole('button', { name: service.nameZh }))
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(recorder.current!.getChangeset()).toBeNull()

    await user.click(screen.getByRole('button', { name: service.nameZh }))
    await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ catalogItemId: service.id, indicationCode: 'clinical-evaluation' }),
    ]))
  })

  it('continuously adds laboratory tests inline via matrix & autocomplete without modal dialogs or sessionStorage, and enforces the 8-item cap', async () => {
    const services = Array.from({ length: 9 }, (_, index) => ({
      ...service,
      id: `lab-${index}`,
      nameZh: `合成检验${index}`,
    }))
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const page = props({ referenceSearch: { ...props().referenceSearch, data: { items: services, page: 1, pageSize: 20, total: 9 } } })
    render(<LaboratoryPage {...page} />, { recorder })
    const user = userEvent.setup()

    expect(document.querySelector('[data-agent-catalog="laboratory"]')).not.toBeNull()
    for (let index = 0; index < 8; index += 1) {
      await user.click(screen.getByRole('button', { name: `合成检验${index}` }))
    }
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(8)

    const addInput = screen.getByRole('combobox', { name: '搜索并添加检验项目' })
    await user.click(addInput)
    await user.type(addInput, '合成检验8')
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加检验项目' })
    await user.click(within(listbox).getByRole('option', { name: /合成检验8/ }))

    expect(screen.getByText('最多保留 8 项，请先签批或移除项目。')).toBeTruthy()
    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    const table = within(pending.getByRole('table'))
    expect(table.getByText('合成检验0')).toBeTruthy()
    expect(table.queryByText('合成检验8')).toBeNull()
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(8)
    expect(Object.keys(sessionStorage)).toEqual([])
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    expect(page.actions.issue.onSubmit).not.toHaveBeenCalled()

    await user.click(pending.getByRole('button', { name: '清空待签批' }))
    expect(recorder.current?.edits.at(-1)).toEqual([
      { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'discard-group' },
    ])
  })

  it('disables unpriced lab items in both high-frequency matrix and inline autocomplete, and aggregates specimen tube caps in footer', async () => {
    const cbcService: CaseLaboratoryCatalogSearch['items'][number] = {
      ...service,
      id: 'lab-cbc-purple',
      nameZh: '血常规五分类',
      referenceConcept: { ...service.referenceConcept, code: '6690-2', display: '白细胞计数' },
      specimen: { code: 'edta-blood', display: 'EDTA 全血' },
      outpatientBilling: { ...service.outpatientBilling!, priceFen: 2000 },
    }
    const biochemService: CaseLaboratoryCatalogSearch['items'][number] = {
      ...service,
      id: 'lab-chem-yellow',
      nameZh: '肝肾功能生化',
      referenceConcept: { ...service.referenceConcept, code: '2345-7', display: '生化' },
      specimen: { code: 'serum', display: '血清' },
      outpatientBilling: { ...service.outpatientBilling!, priceFen: 6500 },
    }
    const { outpatientBilling: _unpricedBilling, ...baseUnpriced } = service
    const unpricedService: CaseLaboratoryCatalogSearch['items'][number] = {
      ...baseUnpriced,
      id: 'lab-unpriced',
      nameZh: '未定价专项检验',
    }
    const page = props({
      referenceSearch: {
        ...props().referenceSearch,
        data: { items: [cbcService, biochemService, unpricedService], page: 1, pageSize: 20, total: 3 },
      },
    })
    render(<LaboratoryPage {...page} />)
    const user = userEvent.setup()

    const addInput = screen.getByRole('combobox', { name: '搜索并添加检验项目' })
    await user.click(addInput)
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加检验项目' })
    expect(within(listbox).getByRole('option', { name: /未定价专项检验/ }).getAttribute('aria-disabled')).toBe('true')
    await user.keyboard('{Escape}')

    expect(document.querySelector('[data-investigation-matrix]')).toBeNull()
    const quickStrip = document.querySelector('[data-inline-quick-strip]') as HTMLElement
    expect(quickStrip).not.toBeNull()
    await user.click(within(quickStrip).getByRole('button', { name: '血常规五分类' }))
    await user.click(within(quickStrip).getByRole('button', { name: '肝肾功能生化' }))

    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    const summary = pending.getByText(/采血管 \/ 科室汇总/).parentElement!
    expect(summary.querySelector('.clinmesh-specimen-cap[data-cap="purple"]')).not.toBeNull()
    expect(summary.querySelector('.clinmesh-specimen-cap[data-cap="yellow"]')).not.toBeNull()
    expect(summary.textContent).toContain('EDTA-K2 紫头管 ×1')
    expect(summary.textContent).toContain('促凝黄头管 ×1')
    expect(pending.getByText('待签 2 / 8')).toBeTruthy()
    expect(pending.queryByText('待签 2 项')).toBeNull()
    expect(pending.getByText('预估合计').closest('[data-order-estimated-total]')?.textContent).toBe('预估合计 ¥85.00')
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
    expect(screen.getAllByText(/25[.]00/).length).toBeGreaterThanOrEqual(1)
  })

  it('shows service metadata & outpatient price in inline autocomplete and supports catalog pagination/retry', async () => {
    const page = props()
    const firstSearch = { ...page.referenceSearch, data: { items: [service], page: 1, pageSize: 1, total: 2 } }
    const { rerender } = render(<LaboratoryPage {...page} referenceSearch={firstSearch} />)
    const user = userEvent.setup()

    const addInput = screen.getByRole('combobox', { name: '搜索并添加检验项目' })
    await user.click(addInput)
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加检验项目' })
    const opt = within(listbox).getByRole('option', { name: '合成检验项目 SYN-1' })
    expect(opt.textContent).toContain('静脉血')
    expect(opt.textContent).toContain('1 项指标')
    expect(opt.textContent).toContain('180 分钟')
    expect(opt.textContent).toContain('¥25.00')

    expect(within(listbox).getByRole('button', { name: '上一页' }).hasAttribute('disabled')).toBe(true)
    await user.click(within(listbox).getByRole('button', { name: '下一页' }))
    expect(page.referenceSearch.onSearch).toHaveBeenLastCalledWith('', 2)

    rerender(<LaboratoryPage {...page} referenceSearch={{ ...firstSearch, error: new Error('synthetic catalog failure'), isError: true }} />)
    expect(within(listbox).getByRole('alert').textContent).toContain('无法加载本院检验目录')
    await user.click(within(listbox).getByRole('button', { name: '重试' }))
    expect(page.referenceSearch.onSearch).toHaveBeenLastCalledWith('', 2)
  })

  it('mid-orders 待开清单列出检查依据，全部加入后建议消失', async () => {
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
          rationale: '合成检查指征',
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
    const group = initialChangeset.groups[0]!
    const incomplete = { ...group.agentDrafts[0]!, draftId: 'incomplete', rowId: 'missing',
      fieldPath: 'investigation.items[missing]', rationale: '待核对项目', value: { rowId: 'missing' } }
    const first = render(<LaboratoryPage {...props()} />, { initialChangeset: {
      ...initialChangeset, groups: [{ ...group, agentDrafts: [...group.agentDrafts, incomplete] }],
    } })
    expect(screen.getByText('待补选项目或指征')).toBeTruthy()
    expect(screen.getByText('待核对项目')).toBeTruthy()
    first.unmount()
    const blocked = { ...incomplete, value: { rowId: 'missing', serviceId: service.id, indication: 'synthetic' },
      precheck: { ...incomplete.precheck, status: 'blocked' as const, issues: [{ severity: 'hard-block' as const,
        code: 'CHANGESET_PAYLOAD_SCHEMA_INVALID', source: 'schema' as const, message: '缺少检验目录编号' }] } }
    const mixed = render(<LaboratoryPage {...props()} />, { recorder, initialChangeset: {
      ...initialChangeset, groups: [{ ...group, agentDrafts: [...group.agentDrafts, blocked] }],
    } })
    expect(screen.getByText('缺少检验目录编号')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '全部加入' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '全部加入' })).toBeNull())
    expect(recorder.current?.adoptions).toEqual([{ scope: 'section', groupId: group.groupId, draftIds: ['draft-lab-1'] }])
    await userEvent.click(screen.getByRole('button', { name: '忽略' }))
    await waitFor(() => expect(screen.queryByText('缺少检验目录编号')).toBeNull())
    mixed.unmount()
    render(<LaboratoryPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()

    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    expect(pending.getByText('合成检验项目')).toBeTruthy()
    expect(pending.queryByText(/助手建议/)).toBeNull()
    expect(pending.getByText(/依据 合成检查指征/)).toBeTruthy()
    expect(pending.getByRole('button', { name: '加入' })).toBeTruthy()
    await user.click(pending.getByRole('button', { name: '全部加入' }))
    await waitFor(() => expect(pending.queryByText(/合成检查指征/)).toBeNull())
    expect(recorder.current?.adoptions).toEqual([{ scope: 'section', groupId: 'grp-lab-1', draftIds: ['draft-lab-1'] }])
  })

  it.each(['zh-CN', 'en-US'] as const)('lets a doctor cancel incompatible truth inline without offering a retry in %s', async locale => {
    const failed: LaboratoryRequest = {
      ...request('failed', '不兼容合成检验', ''),
      status: 'generation-failed',
      generationError: { code: 'INVESTIGATION_TRUTH_INCOMPATIBLE', message: 'Synthetic truth unit mismatch' },
    }
    delete failed.report
    const api = recoveryApi(failed), zh = locale === 'zh-CN'
    renderRecovery(api, { locale })
    expect(screen.getByText(zh
      ? '该病例的检验数据与申请的结果定义或单位不兼容，无法生成结果。请取消此申请。'
      : 'This case’s laboratory data is incompatible with the requested result definition or unit. Cancel this request.')).toBeTruthy()
    const title = zh ? '不兼容合成检验' : service.nameEn
    expect(screen.getByText(zh ? '未出结果' : 'No result')).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh ? `重试：${title}` : `Retry: ${title}` })).toBeNull()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: zh ? `取消申请：${title}` : `Cancel request: ${title}` }))
    const confirmation = within(screen.getByRole('dialog', { name: zh ? '取消申请核对' : 'Review request cancellation' }))
    expect(confirmation.getByText(zh ? '未出结果 · 取消原因：不再需要' : /Reason: no longer needed/)).toBeTruthy()
    if (!zh) expect(confirmation.queryByText(/未出结果|未取得结果|不再需要|取消申请/)).toBeNull()
    expect(api.posts).toHaveLength(0)
    await user.click(confirmation.getByRole('button', { name: zh ? '确认取消申请' : 'Confirm cancellation' }))
    await waitFor(() => expect(screen.getByRole('region', { name: zh ? '取消申请结果' : 'Cancellation results' }).textContent).toContain(zh ? '办理成功' : 'Completed successfully'))
    expect(api.posts).toEqual([{ action: 'cancel', key: expect.any(String), body: {
      expectedVersions: { 'ServiceRequest/service-request-failed': '1', 'Task/task-failed': '1' },
      input: { expectedRequestVersion: 1, reasonCode: 'no-longer-needed' },
    } }])
    expect(api.facts().laboratoryRequests!.requests[0]).toMatchObject({ id: 'failed', status: 'cancelled', version: 2,
      serviceRequestId: 'service-request-failed', serviceRequestVersion: '2', taskId: 'task-failed', taskVersion: '2' })
    await waitFor(() => expect(screen.queryByRole('button', { name: zh ? `取消申请：${title}` : `Cancel request: ${title}` })).toBeNull())
  })

  it.each(['INVESTIGATION_OUTPUT_INVALID', 'AI_TIMEOUT', 'AI_REQUEST_FAILED', 'INVESTIGATION_UNSUPPORTED'])(
    'offers inline cancellation alongside the existing recovery for %s', async code => {
      const failed: LaboratoryRequest = { ...request('failed', '失败合成检验', ''), status: 'generation-failed',
        generationError: { code, message: 'Synthetic failure' } }
      delete failed.report
      const api = recoveryApi(failed)
      const user = userEvent.setup()
      renderRecovery(api)
      expect(screen.getByRole('button', { name: '取消申请：失败合成检验' })).toBeTruthy()
      const unsupported = code === 'INVESTIGATION_UNSUPPORTED', label = unsupported ? '取消' : '重试'
      expect(screen.queryByRole('button', { name: '重试：失败合成检验' }) === null).toBe(unsupported)
      await user.click(screen.getByRole('button', { name: `${unsupported ? '取消申请' : '重试'}：失败合成检验` }))
      const preview = within(screen.getByRole('dialog', { name: `${label}申请核对` }))
      expect(api.posts).toHaveLength(0)
      await user.click(preview.getByRole('button', { name: `确认${label}申请` }))
      await waitFor(() => expect(screen.getByRole('region', { name: `${label}申请结果` }).textContent).toContain('办理成功'))
      expect(api.posts).toEqual([{ action: unsupported ? 'cancel' : 'retry', key: expect.any(String), body: unsupported ? {
        expectedVersions: { 'ServiceRequest/service-request-failed': '1', 'Task/task-failed': '1' },
        input: { expectedRequestVersion: 1, reasonCode: 'no-longer-needed' },
      } : { expectedVersions: { 'Task/task-failed': '1' }, input: { expectedRequestVersion: 1 } } }])
      expect(api.facts().laboratoryRequests!.requests[0]).toMatchObject({ id: 'failed', status: unsupported ? 'cancelled' : 'in-progress', version: 2,
        serviceRequestId: 'service-request-failed', serviceRequestVersion: unsupported ? '2' : '1', taskId: 'task-failed', taskVersion: '2' })
    },
  )

  it.each(['cancel', 'retry'] as const)('blocks both inline actions while %s is pending', async action => {
    const failed: LaboratoryRequest = { ...request('failed', '失败合成检验', ''), status: 'generation-failed',
      generationError: { code: 'INVESTIGATION_OUTPUT_INVALID', message: 'Synthetic output error' } }
    delete failed.report
    const api = recoveryApi(failed, true), user = userEvent.setup(), label = action === 'cancel' ? '取消' : '重试'
    renderRecovery(api)
    await user.click(screen.getByRole('button', { name: `${action === 'cancel' ? '取消申请' : '重试'}：失败合成检验` }))
    await user.click(within(screen.getByRole('dialog', { name: `${label}申请核对` })).getByRole('button', { name: `确认${label}申请` }))
    await waitFor(() => expect(api.posts).toHaveLength(1))
    for (const name of ['取消申请：失败合成检验', '重试：失败合成检验']) {
      const button = screen.getByRole('button', { name })
      expect(button.hasAttribute('disabled')).toBe(true)
      await user.click(button)
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.posts.map(item => item.action)).toEqual([action])
    api.releaseResponse()
    await waitFor(() => expect(screen.getByRole('region', { name: `${label}申请结果` }).textContent).toContain('办理成功'))
  })

  it.each([
    { readOnly: true, status: 'generation-failed' as const, word: '未出结果' },
    { readOnly: false, status: 'in-progress' as const, word: '检查中' },
    { readOnly: false, status: 'accepted' as const, word: '检查中' },
  ])('shows the status word without inline actions with %o', async ({ readOnly, status, word }) => {
    const current: LaboratoryRequest = { ...request('current', '合成检验', ''), status }
    delete current.report
    const api = recoveryApi(current)
    renderRecovery(api, { readOnly })
    expect(screen.getByText(word)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /：合成检验$/ })).toBeNull()
    expect(api.posts).toHaveLength(0)
  })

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
    expect(screen.queryByRole('combobox', { name: '搜索并添加检验项目' })).toBeNull()
    expect(screen.queryByRole('button', { name: /确认已阅/ })).toBeNull()
    unmount()

    const en = props({ locale: 'en-US', messages: getWorkspaceMessages('en-US') })
    render(<LaboratoryPage {...en} />)
    expect(screen.getByText('No pending laboratory orders')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Search and add laboratory item' })).toBeTruthy()
  })

  it('keeps cancelled records in management when a request search or progress filter has no matches', async () => {
    const cancelled: LaboratoryRequest = { ...request('cancelled', '已取消合成项目', ''), status: 'cancelled' }
    delete cancelled.report
    render(<LaboratoryPage {...props({ detail: { ...detail, laboratoryRequests: {
      draftVersion: 0, reportingSupported: true, requests: [cancelled] } } })} />)
    const user = userEvent.setup()
    const list = within(screen.getByRole('region', { name: '申请列表' }))
    expect(list.getByRole('button', { name: /已取消合成项目/ })).toBeTruthy()
    await user.click(list.getByRole('button', { name: '进行中' }))
    expect(list.getByText('没有匹配的申请')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '搜索并添加检验项目' })).toBeTruthy()
    await user.click(list.getByRole('button', { name: '查看全部申请' }))
    await user.type(list.getByRole('textbox', { name: '搜索申请' }), '没有这个项目')
    expect(list.getByText('没有匹配的申请')).toBeTruthy()
    await user.click(list.getByRole('button', { name: '查看全部申请' }))
    expect(list.getByRole('button', { name: /已取消合成项目/ })).toBeTruthy()
    expect(list.getByRole('textbox', { name: '搜索申请' }).getAttribute('value')).toBe('')
  })

  it('shows acknowledged query results without a separate single-report write button and can return to all requests', async () => {
    const current = request('first', '合成第一项', '当前结论')
    current.previousReports = [report('历史结论', 'historical-report')]
    const page = props({ detail: { ...detail, laboratoryRequests: {
      draftVersion: 0, reportingSupported: true, requests: [current] } } })
    const { rerender } = render(<LaboratoryPage {...page} />)
    const user = userEvent.setup()
    const list = within(screen.getByRole('region', { name: '申请列表' }))
    await user.click(list.getByRole('button', { name: '待查看' }))
    expect(screen.queryByRole('button', { name: '确认已阅 合成第一项' })).toBeNull()
    const acknowledged: LaboratoryRequest = { ...current, status: 'acknowledged', report: {
      ...current.report!, acknowledgement: { id: 'synthetic-acknowledgement', acknowledgedBy: 'synthetic-doctor',
        acknowledgedAt: '2026-10-10T10:30:00+08:00' } } }
    rerender(<LaboratoryPage {...page} detail={{ ...detail, laboratoryRequests: {
      draftVersion: 0, reportingSupported: true, requests: [acknowledged] } }} />)
    expect(screen.getByText('共 1 份申请 · 0 份待查看')).toBeTruthy()
    expect(list.getByText('没有匹配的申请')).toBeTruthy()
    expect(screen.getByText('当前结论')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '搜索并添加检验项目' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '确认已阅 合成第一项' })).toBeNull()
    await user.click(list.getByRole('button', { name: '查看全部申请' }))
    expect(list.getByRole('button', { name: /合成第一项/ }).getAttribute('aria-pressed')).toBe('true')
  })
  it('pages the inline catalog dropdown, retries a failed page and resets to page one for an unmatched search', async () => {
    const page = props()
    const firstSearch = { ...page.referenceSearch, data: { items: [service], page: 1, pageSize: 1, total: 2 } }
    const { rerender } = render(<LaboratoryPage {...page} referenceSearch={firstSearch} />)
    const user = userEvent.setup()
    const addInput = screen.getByRole('combobox', { name: '搜索并添加检验项目' })
    await user.click(addInput)
    const listbox = within(await screen.findByRole('listbox', { name: '搜索并添加检验项目' }))
    expect(listbox.getByRole('button', { name: '上一页' }).hasAttribute('disabled')).toBe(true)
    await user.click(listbox.getByRole('button', { name: '下一页' }))
    expect(page.referenceSearch.onSearch).toHaveBeenLastCalledWith('', 2)
    rerender(<LaboratoryPage {...page} referenceSearch={{ ...firstSearch, error: new Error('synthetic catalog failure'), isError: true }} />)
    expect(listbox.getByRole('alert').textContent).toContain('无法加载本院检验目录')
    await user.click(listbox.getByRole('button', { name: '重试' }))
    expect(page.referenceSearch.onSearch).toHaveBeenLastCalledWith('', 2)
    const secondSearch = { ...firstSearch, data: { items: [{ ...service, id: 'second-service', nameZh: '合成第二页项目' }],
      page: 2, pageSize: 1, total: 2 } }
    rerender(<LaboratoryPage {...page} referenceSearch={secondSearch} />)
    expect(listbox.getByRole('option', { name: '合成第二页项目 SYN-1' })).toBeTruthy()
    expect(listbox.queryByRole('alert')).toBeNull()
    expect(listbox.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true)
    await user.type(addInput, '没有这个项目')
    await waitFor(() => expect(page.referenceSearch.onSearch).toHaveBeenLastCalledWith('没有这个项目', 1))
    rerender(<LaboratoryPage {...page} referenceSearch={{ ...firstSearch,
      data: { items: [], page: 1, pageSize: 1, total: 0 } }} />)
    expect(listbox.getByText('没有匹配的检验项目')).toBeTruthy()
  })
  it('presents the inline laboratory grid cleanly without legacy explanatory noise', () => {
    render(<LaboratoryPage {...props()} />)
    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    expect(pending.getByRole('combobox', { name: '搜索并添加检验项目' })).toBeTruthy()
    expect(screen.queryByText('尚未选择检验项目')).toBeNull()
    expect(screen.queryByText(/同类待开项目最多 8 项/)).toBeNull()
    expect(pending.queryByText('修改等待自动保存')).toBeNull()
  })
  it('adds a laboratory item inline and switches its indication via micro-popover without overwriting the server draft', async () => {
    const multiIndicationService = { ...service, allowedIndicationCodes: ['clinical-evaluation', 'fever'] }
    const page = props({
      referenceSearch: {
        ...props().referenceSearch,
        data: { items: [multiIndicationService], page: 1, pageSize: 20, total: 1 },
      },
    })
    function Page() {
      const [itemId, setItemId] = useState('')
      const [indication, setIndication] = useState('')
      return <LaboratoryPage {...page} indicationCode={indication} laboratoryItemId={itemId}
        onIndicationChange={setIndication} onLaboratoryItemChange={setItemId} />
    }
    render(<Page />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '合成检验项目' }))
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    const row = pending.getByText('合成检验项目').closest('[data-changeset-row-mode="adopted"]')
    expect(row).not.toBeNull()
    expect(row?.textContent).toContain('临床评估')
    // Switch indication inline via pill micro-popover
    await user.click(pending.getByRole('button', { name: '合成检验项目 检验适应证' }))
    await user.click(await screen.findByRole('button', { name: '发热' }))
    await waitFor(() => expect(row?.textContent).toContain('发热'))
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })
  it('keeps quick-add strip visible without high-frequency matrix when returned reports already exist', () => {
    render(<LaboratoryPage {...props({ detail: { ...detail, laboratoryRequests: {
      draftVersion: 0, reportingSupported: true, requests: [request('first', '合成第一项', '第一份结论')] } } })} />)
    expect(document.querySelector('[data-investigation-matrix]')).toBeNull()
    expect(document.querySelector('[data-inline-quick-strip]')).not.toBeNull()
  })
  it('edits an imported manual row in the shared pending list', async () => {
    const labGroup = createMockChangesetGroup({
      groupKind: 'investigation-batch',
      investigationKind: 'laboratory',
      payload: {
        items: [{
          rowId: 'lab-synthetic-laboratory-service',
          catalogItemId: service.id,
          indicationCode: 'clinical-evaluation',
        }],
      },
    })
    const router = createMockChangesetRouter({ initialBySubject: { [detail.caseId]: [labGroup] } })
    const page = props({ laboratoryItemId: service.id, indicationCode: 'clinical-evaluation' })
    render(<LaboratoryPage {...page} />, { initialChangeset: router.getChangeset(detail.caseId) })
    const user = userEvent.setup()
    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    expect(await pending.findByText('合成检验项目')).toBeTruthy()
    expect(pending.getByText(/临床评估/)).toBeTruthy()
    await user.click(pending.getByRole('button', { name: '移除 合成检验项目' }))
    await waitFor(() => expect(within(pending.getByRole('table')).queryByText('合成检验项目')).toBeNull())
    expect(page.onLaboratoryItemChange).not.toHaveBeenCalled()
    expect(page.onIndicationChange).not.toHaveBeenCalled()
  })
  it('supports inline catalog selection by candidate name with zero modal dialogs', async () => {
    const page = props()
    const firstSearch = { ...page.referenceSearch, data: { items: [service], page: 1, pageSize: 20, total: 1 } }
    render(<LaboratoryPage {...page} referenceSearch={firstSearch} />)
    const user = userEvent.setup()
    const addInput = screen.getByRole('combobox', { name: '搜索并添加检验项目' })
    await user.click(addInput)
    const listbox = within(await screen.findByRole('listbox', { name: '搜索并添加检验项目' }))
    await user.click(listbox.getByRole('option', { name: '合成检验项目 SYN-1' }))
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    const pending = within(screen.getByRole('region', { name: '待签批检验项目' }))
    expect(pending.getByText('合成检验项目')).toBeTruthy()
    expect(pending.getByText('临床评估')).toBeTruthy()
  })
  it('groups the request list count beside the heading and inlines the status badge with the item name', () => {
    render(<LaboratoryPage {...props({ detail: { ...detail, laboratoryRequests: {
      draftVersion: 0, reportingSupported: true, requests: [request('first', '合成第一项', '第一份结论')] } } })} />)
    const list = within(screen.getByRole('region', { name: '申请列表' }))
    const heading = list.getByText('已开具')
    const count = list.getByText('共 1 份申请 · 1 份待查看')
    expect(count.className).toContain('text-xs')
    expect(heading.parentElement).toBe(count.parentElement)
    const item = list.getByRole('button', { name: /合成第一项/ })
    expect(item.className).toContain('items-center')
    expect(item.className).not.toContain('flex-col')
  })
  it('gives the request search empty state a reassuring description and a compact reset action', async () => {
    const cancelled: LaboratoryRequest = { ...request('cancelled', '已取消合成项目', ''), status: 'cancelled' }
    delete cancelled.report
    render(<LaboratoryPage {...props({ detail: { ...detail, laboratoryRequests: {
      draftVersion: 0, reportingSupported: true, requests: [cancelled] } } })} />)
    const user = userEvent.setup()
    const list = within(screen.getByRole('region', { name: '申请列表' }))
    await user.click(list.getByRole('button', { name: '进行中' }))
    expect(list.getByText('没有匹配的申请')).toBeTruthy()
    expect(list.getByText('搜索为空不会删除申请记录。')).toBeTruthy()
    const reset = list.getByRole('button', { name: '查看全部申请' })
    expect(reset.className).toContain('h-7')
    await user.click(reset)
    expect(list.getByRole('button', { name: /已取消合成项目/ })).toBeTruthy()
  })
})

describe('检验页签右列布局', () => {
  it('keeps a single recommendation panel in the pending column by default', () => {
    render(<LaboratoryPage {...props()} />)
    const pending = document.querySelector('[data-order-pending]')
    expect(pending).not.toBeNull()
    // A11：右辅助列默认只保留一个推荐/待处理面板，不堆叠其它区块。
    const panels = within(pending as HTMLElement).getAllByRole('region')
    expect(panels).toHaveLength(1)
    expect(panels[0]?.getAttribute('aria-label')).toBe('待签批检验项目')
    expect(screen.getAllByRole('region', { name: '待签批检验项目' })).toHaveLength(1)
  })

  it('deduplicates quickStripItems against AI suggestion rows and unhandled high-risk pack rule-out rows', async () => {
    const at = '2026-12-25T10:00:00+08:00'
    const aiLab: CaseLaboratoryCatalogSearch['items'][number] = { ...service, id: 'lab-ai-1', nameZh: 'AI 建议血常规' }
    const packLab: CaseLaboratoryCatalogSearch['items'][number] = { ...service, id: 'lab-pack-1', nameZh: '排雷 D-二聚体' }
    const otherLab: CaseLaboratoryCatalogSearch['items'][number] = { ...service, id: 'lab-other-1', nameZh: '血清肌酐测定' }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/clinical-prompts')) {
        if (url.searchParams.get('timing') === 'report-arrived') {
          return Response.json({ blockedAuditCount: 0, cards: [], evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: detail.caseId, subjectKind: 'outpatient' })
        }
        return Response.json({
          blockedAuditCount: 0,
          cards: [{
            basedOnFactVersions: [],
            blockingTier: 'none',
            cardId: 'card-lab-rule-out',
            category: 'rule-out-checklist',
            deliveryMode: 'display',
            detail: '高危胸痛排雷',
            indicator: 'warning',
            knowledgeSnapshotVersion: '1',
            knowledgeStatus: 'published',
            packId: 'p-1',
            packVersion: '1',
            ruleOutItems: [{
              allowedIndicationCodes: ['clinical-evaluation'],
              catalogItemId: packLab.id,
              catalogItemKind: 'laboratory',
              id: 'd-dimer',
              itemCodes: ['48065-7'],
              labelZh: packLab.nameZh,
              purposeZh: '排查肺栓塞',
              reviewedService: { id: packLab.id, outpatientBilling: packLab.outpatientBilling, version: 1 },
              status: 'not-ordered',
            }],
            source: { label: '专病包' },
            summary: '排雷清单',
            timing: 'encounter-open',
          }],
          evaluatedAt: at,
          historicalReplay: null,
          llmInvocationCount: 0,
          sideBySideGroups: [],
          subjectId: detail.caseId,
          subjectKind: 'outpatient',
        })
      }
      if (url.pathname.endsWith('/disease-packs')) {
        return Response.json({ evaluatedAt: at, packs: [], subjectId: detail.caseId, subjectKind: 'outpatient' })
      }
      return Response.json({ items: [] })
    }))

    const group = createMockChangesetGroup({ groupKind: 'investigation-batch', investigationKind: 'laboratory', payload: { items: [] } })
    group.agentDrafts.push({
      draftId: 'draft-ai-lab',
      fieldPath: 'investigation.items',
      rowId: 'ai-lab-row',
      kind: 'list-add',
      value: { rowId: 'ai-lab-row', catalogItemId: aiLab.id, indicationCode: 'clinical-evaluation' },
      turnId: 'turn-1',
      proposedByActorId: 'agent-test',
      proposedByPractitionerRoleId: null,
      proposedAt: at,
      sourceReferences: [],
      stale: false,
      staleReason: null,
      staleDetectedAt: null,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: at, issues: [] },
    })
    const router = createMockChangesetRouter({ initialBySubject: { [detail.caseId]: [group] } })
    const page = props({
      referenceSearch: {
        ...props().referenceSearch,
        data: { items: [aiLab, packLab, otherLab], page: 1, pageSize: 20, total: 3 },
      },
    })
    render(<LaboratoryPage {...page} />, { initialChangeset: router.getChangeset(detail.caseId) })

    expect(await screen.findByText('排雷 1 项')).toBeTruthy()
    const quickStrip = document.querySelector('[data-inline-quick-strip]')!
    expect(quickStrip).not.toBeNull()
    expect(within(quickStrip as HTMLElement).getByRole('button', { name: otherLab.nameZh })).toBeTruthy()
    expect(within(quickStrip as HTMLElement).queryByRole('button', { name: aiLab.nameZh })).toBeNull()
    expect(within(quickStrip as HTMLElement).queryByRole('button', { name: packLab.nameZh })).toBeNull()
  })
})
