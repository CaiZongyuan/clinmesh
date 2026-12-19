// @vitest-environment jsdom
import '../../shell/workspace-catalogs.ts'
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { doctorCaseDetailSchema, type SessionContext, type ImagingRequest, type PathologyRequest, type PathologyServiceSnapshot } from '@clinmesh/contracts/his'
import { InvestigationOverview } from './investigation-overview.tsx'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useImagingViewState } from './imaging-page.tsx'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'
import { PathologyPage, type PathologyPageActions } from './pathology-page.tsx'
import { PluginRegistryProvider } from '../../shell/plugin-registry.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

// 切片引擎依赖真实 canvas，在浏览器合同测试中验证；这里用替身表达“切片已成功显示”。
vi.mock('../../plugins/imaging-viewer/imaging-viewer.tsx', () => ({
  ImagingViewer: ({ onFrameShown, source }: { onFrameShown?: () => void; source: { study: { available: boolean } } }) => (
    source.study.available
      ? <button onClick={onFrameShown} type="button">切片已显示</button>
      : <p>影像暂不可用</p>
  ),
}))

const service: PathologyServiceSnapshot = {
  outpatientBilling: { id: 'synthetic-price', version: 1, priceFen: 2500, currency: 'CNY', unit: '项目', source: 'synthetic-outpatient-investigation-2026-10-26-v1', effectiveOn: '2026-08-24' },
  applicability: '既往乳腺手术切除标本切片的会诊复核',
  bodySite: '乳腺',
  code: 'PATH-BREAST-SLIDE-CONSULT',
  department: '病理科',
  examCode: 'breast-slide-consultation',
  id: 'pathology-breast-slide-consultation',
  name: '乳腺切片病理会诊',
  reportSections: ['specimen', 'microscopy', 'diagnosis', 'immunohistochemistry', 'note'],
  specimenType: '既往手术切除标本的石蜡切片',
  stain: 'HE',
  version: 1,
}
const lumpectomy = { code: '392021009', display: '乳房肿块切除术', performedAt: '2022-04-01T08:00:00+08:00', sourceReference: 'urn:uuid:procedure-0' }
const excision = { code: '392023007', display: '乳腺病灶切除术', performedAt: '2023-01-05T08:00:00+08:00', sourceReference: 'urn:uuid:procedure-1' }

function request(overrides: Partial<PathologyRequest> = {}): PathologyRequest {
  return {
    id: 'request-1',
    previousReports: [],
    purpose: '外院手术切片复核',
    service,
    serviceRequestId: 'service-request-1',
    serviceRequestVersion: '2',
    sourceProcedure: lumpectomy,
    status: 'reported',
    taskId: 'task-1',
    taskVersion: '4',
    version: 4,
    ...overrides,
  }
}

const report = {
  diagnosis: '乳腺浸润性导管癌。原始资料未提供组织学分级。',
  diagnosticReportId: 'report-1',
  diagnosticReportVersion: '1',
  immunohistochemistry: '以下结果引自原始病理资料，本次会诊未提供免疫组化切片。ER：阳性；PR：阳性；HER2：阴性。',
  issuedAt: '2026-06-01T10:00:00+08:00',
  microscopy: '送检切片为 HE 染色乳腺组织，见浸润性癌。',
  note: '本次会诊切片为原发灶组织，未包含淋巴结。',
  receivedAt: '2026-06-01T10:00:00+08:00',
  revisionNumber: 1,
  specimen: { procedure: lumpectomy, slideCount: 1, specimenId: 'specimen-1', stain: 'HE' as const },
  status: 'final' as const,
  studyId: 'study-1',
}

function commandResponse(data: unknown) {
  return { auditId: 'audit-1', data, effects: [], requestId: 'request-id-1', warnings: [] }
}

const actionSession: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor', organizationId: 'organization-outpatient', locationId: 'location-outpatient', roleCode: 'outpatient-doctor' },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
}
const adminAsDoctorSession: SessionContext = {
  ...actionSession,
  actor: { ...actionSession.actor, practitionerRoleId: 'practitioner-role-outpatient-doctor', roleCode: 'outpatient-doctor' },
  availableRoles: [
    {
      code: 'administrator',
      id: 'practitioner-role-administrator',
      locationId: 'location-administrator',
      organizationId: 'organization-outpatient',
      practitionerId: 'practitioner-administrator',
      practitionerName: '合成管理员',
    },
    {
      code: 'outpatient-doctor',
      id: 'practitioner-role-outpatient-doctor',
      locationId: 'location-outpatient',
      organizationId: 'organization-outpatient',
      practitionerId: 'practitioner-doctor',
      practitionerName: '合成医生',
    },
  ],
}
const actionContext = { session: actionSession, caseId: 'case-1', patientId: 'patient-1', encounterId: 'encounter-1', patientName: '合成检查患者', onChanged: () => undefined }
function actionCase(kind: 'imaging' | 'pathology', requests: ImagingRequest[] | PathologyRequest[]) {
  return { registrationNumber: null, allergies: [], caseId: 'case-1', consultation: { turns: [], version: 1 },
    encounter: { id: 'encounter-1', status: 'in-progress', versionId: '3' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成检查患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    [kind === 'imaging' ? 'imagingRequests' : 'pathologyRequests']: { draftVersion: 4, requests } }
}

interface Call { body: unknown; method: string; path: string }

function stubFetch(handler: (call: Call, headers: Headers) => Response): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      method: init?.method ?? 'GET',
      path: new URL(String(input), 'http://localhost').pathname,
    }
    calls.push(call)
    return handler(call, new Headers(init?.headers))
  }))
  return calls
}

function renderPage(
  element: React.JSX.Element,
  options?: {
    initialChangeset?: ClinicalChangesetView | null
    recorder?: { current: OutpatientChangesetTestRecorder | null }
  },
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (node: React.JSX.Element) => (
    <QueryClientProvider client={client}>
      <PluginRegistryProvider enabledModules={['imaging-viewer']}>
        <OutpatientTestChangesetProvider
          initialChangeset={options?.initialChangeset ?? null}
          recorder={options?.recorder}
          subjectId="case-1"
        >
          {node}
        </OutpatientTestChangesetProvider>
      </PluginRegistryProvider>
    </QueryClientProvider>
  )
  const rendered = render(wrap(element))
  return {
    ...rendered,
    rerenderPage: (next: React.JSX.Element) => rendered.rerender(wrap(next)),
  }
}

/** 像医生工作台一样由调用方持有阅片状态。 */
function Page({ actionContext: batchContext, active = true, canCorrect = false, editDraft = false, locale = 'zh-CN', onChanged, onInsertSummary, onSelectRequest, readOnly = false, selectedReportId, session, state }: {
  actionContext?: typeof actionContext
  active?: boolean
  canCorrect?: boolean
  editDraft?: boolean
  locale?: WorkspaceLocale
  onChanged: PathologyPageActions['onChanged']
  onInsertSummary?: PathologyPageActions['onInsertSummary']
  onSelectRequest?: (requestId: string) => void
  readOnly?: boolean
  selectedReportId?: string
  session?: SessionContext | undefined
  state: Parameters<typeof PathologyPage>[0]['state']
}) {
  const view = useImagingViewState('case-1')
  return (
    <PathologyPage
      actions={{ canCorrect, onChanged, onInsertSummary, session, view }}
      actionContext={batchContext}
      active={active}
      caseId="case-1"
      elementId="pathology"
      editDraft={editDraft}
      encounter={{ id: 'encounter-1', versionId: '3' }}
      locale={locale}
      onSelectRequest={onSelectRequest}
      readOnly={readOnly}
      selectedReportId={selectedReportId}
      state={state}
    />
  )
}

const services = { items: [{ available: true, service, sourceProcedures: [lumpectomy, excision] }] }

describe('doctor pathology consultation page', () => {
  beforeEach(() => { sessionStorage.clear() })
  afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('保存失败保留送检手术和会诊目的，原输入可重试', async () => {
    stubFetch(({ path }) => Response.json(path.endsWith('/pathology-services') ? services : { items: [], cards: [], packs: [] }))
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    renderPage(<Page onChanged={vi.fn()} state={{ draftVersion: 0, requests: [] }} />, { recorder })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '添加病理会诊' }))
    const dialog = within(screen.getByRole('dialog'))
    await user.click(dialog.getByRole('button', { name: /乳腺切片病理会诊/ }))
    await user.type(dialog.getByLabelText('会诊目的'), '复核手术切缘')
    recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await user.click(dialog.getByRole('button', { name: '加入病理会诊' }))
    await waitFor(() => expect(dialog.getByRole('button', { name: '加入病理会诊' })).toHaveProperty('disabled', false))
    expect(dialog.getByRole('alert').textContent).toBeTruthy()
    expect(dialog.getByLabelText('会诊目的')).toHaveProperty('value', '复核手术切缘')
    expect(dialog.getByRole('combobox', { name: '送检的既往手术' }).textContent).toContain(lumpectomy.display)
    expect(recorder.current?.getChangeset()).toBeNull()
    await user.click(dialog.getByRole('button', { name: '加入病理会诊' }))
    await waitFor(() => expect(dialog.queryByLabelText('会诊目的')).toBeNull())
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([expect.objectContaining({ serviceId: service.id, sourceProcedureReference: lumpectomy.sourceReference, purpose: '复核手术切缘' })])
  })

  it('continuously adds pathology consultations with independent source procedures and purposes directly into clinical-changeset', async () => {
    const calls = stubFetch(({ path }) => Response.json(path.endsWith('/pathology-services')
      ? {
          items: [
            ...services.items,
            { available: true, service: { ...service, id: 'pathology-second', name: '乳腺切片复核' }, sourceProcedures: [excision] },
          ],
        }
      : { items: [], cards: [], packs: [] }))
    const user = userEvent.setup()
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    renderPage(<Page onChanged={vi.fn()} state={{ draftVersion: 0, requests: [] }} />, { recorder })

    expect(screen.queryByRole('button', { name: '签发申请' })).toBeNull()
    expect(document.querySelector('[data-agent-catalog="pathology"]')).toBeNull()
    await user.click(await screen.findByRole('button', { name: '添加病理会诊' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.queryByRole('combobox', { name: '送检的既往手术' })).toBeNull()
    expect(dialog.queryByLabelText('会诊目的')).toBeNull()
    await user.type(dialog.getByRole('textbox', { name: '搜索病理目录' }), '复核')
    expect(dialog.queryByRole('button', { name: /乳腺切片病理会诊/ })).toBeNull()
    await user.click(dialog.getByRole('button', { name: /乳腺切片复核/ }))
    expect(dialog.getByRole('combobox', { name: '送检的既往手术' }).textContent).toContain('乳腺病灶切除术 · 2023-01-05')
    await user.type(dialog.getByLabelText('会诊目的'), '外')
    expect(dialog.getByRole('button', { name: '加入病理会诊' })).toHaveProperty('disabled', true)
    await user.type(dialog.getByLabelText('会诊目的'), '院手术切片复核，明确病理类型')
    expect(dialog.getByRole('button', { name: '加入病理会诊' })).toHaveProperty('disabled', false)
    await user.click(dialog.getByRole('button', { name: '加入病理会诊' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    await user.clear(dialog.getByRole('textbox', { name: '搜索病理目录' }))
    await user.click(dialog.getByRole('button', { name: /乳腺切片病理会诊/ }))
    expect(dialog.getByRole('combobox', { name: '送检的既往手术' }).textContent).toContain(lumpectomy.display)
    await user.type(dialog.getByLabelText('会诊目的'), '复核另一台手术，核对切缘。')
    await user.click(dialog.getByRole('button', { name: '加入病理会诊' }))
    await user.click(dialog.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const pending = within(screen.getByRole('region', { name: '待签批病理会诊' }))
    expect(pending.getByText('乳腺切片复核')).toBeTruthy()
    expect(pending.getByText('外院手术切片复核，明确病理类型')).toBeTruthy()
    expect(pending.getByText('乳腺切片病理会诊')).toBeTruthy()
    expect(pending.getByText('复核另一台手术，核对切缘。')).toBeTruthy()
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ serviceId: 'pathology-second', sourceProcedureReference: excision.sourceReference, purpose: '外院手术切片复核，明确病理类型' }),
      expect.objectContaining({ serviceId: service.id, sourceProcedureReference: lumpectomy.sourceReference, purpose: '复核另一台手术，核对切缘。' }),
    ])
    expect(Object.keys(sessionStorage)).toEqual([])
    expect(calls.every(call => call.method === 'GET')).toBe(true)

    await user.click(pending.getByRole('button', { name: '清空待签批' }))
    expect(recorder.current?.edits.at(-1)).toEqual([
      { groupKind: 'investigation-batch', investigationKind: 'pathology', action: 'discard-group' },
    ])
  })

  it('shows the continuous composer in English and enforces the 8-item limit without losing the ninth input', async () => {
    const items = Array.from({ length: 9 }, (_, index) => ({
      available: true,
      service: { ...service, id: `pathology-${index}`, name: `合成会诊${index}` },
      sourceProcedures: [lumpectomy],
    }))
    stubFetch(({ path }) => Response.json(path.endsWith('/pathology-services') ? { items } : { items: [], cards: [], packs: [] }))
    const user = userEvent.setup()
    const { unmount } = renderPage(<Page locale="en-US" onChanged={vi.fn()} state={{ draftVersion: 0, requests: [] }} />)

    await user.click(await screen.findByRole('button', { name: 'Add pathology consultation' }))
    const enDialog = within(screen.getByRole('dialog', { name: 'Select a pathology consultation' }))
    await user.click(enDialog.getByRole('button', { name: /^合成会诊0/ }))
    await user.type(enDialog.getByLabelText('Purpose'), 'Review outside slide diagnosis')
    await user.click(enDialog.getByRole('button', { name: 'Add pathology consultation' }))
    await user.click(enDialog.getByText('Close', { exact: true }))
    expect(screen.getByRole('region', { name: 'Pending pathology consultations' }).textContent).toContain('Review outside slide diagnosis')
    unmount()

    renderPage(<Page onChanged={vi.fn()} state={{ draftVersion: 0, requests: [] }} />)
    await user.click(await screen.findByRole('button', { name: '添加病理会诊' }))
    const dialog = within(screen.getByRole('dialog'))
    for (let index = 0; index < 9; index++) {
      await user.click(dialog.getByRole('button', { name: new RegExp(`^合成会诊${index}`) }))
      await user.type(dialog.getByLabelText('会诊目的'), `独立目的${index}`)
      await user.click(dialog.getByRole('button', { name: '加入病理会诊' }))
    }
    expect(dialog.getByRole('alert').textContent).toContain('最多保留 8 项')
    expect((dialog.getByLabelText('会诊目的') as HTMLTextAreaElement).value).toBe('独立目的8')
  })

  it('displays assistant list-add pathology draft rows with source procedure and adopt/dismiss controls', async () => {
    stubFetch(({ path }) => Response.json(path.endsWith('/pathology-services') ? services : { items: [], cards: [], packs: [] }))
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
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
        groupId: 'grp-path-1',
        groupKind: 'investigation-batch',
        investigationKind: 'pathology',
        orderAction: null,
        stepNo: 1,
        createdSeq: 1,
        status: 'draft',
        payload: {},
        lockedFieldPaths: [],
        agentDrafts: [{
          draftId: 'draft-path-1',
          fieldPath: 'investigation.items[path-agent-1]',
          kind: 'list-add',
          rowId: 'path-agent-1',
          value: {
            rowId: 'path-agent-1',
            serviceId: service.id,
            sourceProcedureReference: excision.sourceReference,
            purpose: '助手建议复核病灶切除切片',
          },
          turnId: 'turn-path-1',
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
    renderPage(<Page onChanged={vi.fn()} state={{ draftVersion: 0, requests: [] }} />, { initialChangeset, recorder })
    const user = userEvent.setup()

    const pending = within(screen.getByRole('region', { name: '待签批病理会诊' }))
    expect(await pending.findByText('乳腺切片病理会诊')).toBeTruthy()
    expect(pending.getByText('助手建议复核病灶切除切片')).toBeTruthy()
    expect(pending.getByText(/乳腺病灶切除术/)).toBeTruthy()
    await user.click(pending.getByRole('button', { name: '加入' }))
    expect(recorder.current?.adoptions).toEqual([{ scope: 'entry', groupId: 'grp-path-1', draftId: 'draft-path-1' }])
  })

  it('shows only the selected request detail and keeps the composer entry available', async () => {
    stubFetch(() => Response.json(services))
    const user = userEvent.setup()
    renderPage(<Page onChanged={vi.fn()} state={{ draftVersion: 0, requests: [
      request({ report }),
      request({ id: 'request-2', status: 'acknowledged', report: { ...report, acknowledgement: { acknowledgedAt: report.issuedAt, acknowledgedBy: 'practitioner-1', id: 'ack-2' }, diagnosticReportId: 'report-2', diagnosis: '第二份切片会诊诊断。' } }),
    ] }} />)

    expect(await screen.findByText(report.diagnosis)).toBeTruthy()
    expect(screen.queryByText('第二份切片会诊诊断。')).toBeNull()
    expect(await screen.findByRole('button', { name: '添加病理会诊' })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.click(screen.getByRole('button', { name: /乳腺切片病理会诊.*已复核/ }))
    expect(screen.getByText('第二份切片会诊诊断。')).toBeTruthy()
    expect(screen.queryByText(report.diagnosis)).toBeNull()
  })

  it('opens the targeted historical report while keeping other histories collapsed by default', async () => {
    stubFetch(() => Response.json(services))
    const previousReport = { ...report, diagnosticReportId: 'report-old', diagnosis: '此前报告诊断。' }
    const state = { draftVersion: 0, requests: [request({ report, previousReports: [previousReport] })] }
    const { rerenderPage } = renderPage(<Page onChanged={vi.fn()} state={state} />)
    const history = screen.getByText('历史报告 · 1').closest('details')!
    expect(history.open).toBe(false)

    rerenderPage(<Page onChanged={vi.fn()} selectedReportId="report-old" state={state} />)
    await waitFor(() => expect(history.open).toBe(true))
    expect(within(history).getByText('此前报告诊断。')).toBeTruthy()
  })

  it('unmounts the slide reader while the pathology category is inactive', async () => {
    stubFetch(({ path }) => path.endsWith('/pathology-services')
      ? Response.json(services)
      : Response.json({ available: true, examCode: 'breast-slide-consultation', series: [], studyId: 'study-1' }))
    const user = userEvent.setup()
    const state = { draftVersion: 0, requests: [request({ report })] }
    const { rerenderPage } = renderPage(<Page onChanged={vi.fn()} state={state} />)
    await user.click(screen.getByRole('button', { name: '打开切片' }))
    expect(await screen.findByRole('button', { name: '切片已显示' })).toBeTruthy()

    rerenderPage(<Page active={false} onChanged={vi.fn()} state={state} />)
    expect(screen.queryByRole('button', { name: '切片已显示' })).toBeNull()
    expect(screen.queryByRole('button', { name: '确认已阅' })).toBeNull()
  })

  it('keeps completed consultations readable with corrections but without request writes', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    renderPage(<Page canCorrect onChanged={vi.fn()} readOnly state={{ draftVersion: 0, requests: [request({ report })] }} />)

    expect(screen.getByText(report.diagnosis)).toBeTruthy()
    expect(screen.getByText('更正报告（管理员）')).toBeTruthy()
    expect(screen.getByRole('button', { name: '打开切片' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '添加病理会诊' })).toBeNull()
    expect(screen.queryByRole('button', { name: '确认已阅' })).toBeNull()
    expect(screen.queryByRole('button', { name: '签发申请' })).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('shows a consultation the hospital does not offer and a history without a source procedure', async () => {
    stubFetch(() => Response.json({
      items: [
        { available: true, service, sourceProcedures: [] },
        { available: false, service: { ...service, id: 'pathology-other', name: '其他切片会诊' }, sourceProcedures: [] },
      ],
    }))
    renderPage(<Page onChanged={vi.fn()} state={{ draftVersion: 0, requests: [] }} />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: '添加病理会诊' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText('其他切片会诊')).toBeTruthy()
    expect(dialog.getByText('本院当前未开展')).toBeTruthy()
    expect(dialog.getAllByText('无可送检的既往手术')).toHaveLength(2)
    expect(dialog.getByRole('button', { name: /其他切片会诊/ })).toHaveProperty('disabled', true)
    expect(dialog.getByRole('button', { name: new RegExp(`^${service.name}`) })).toHaveProperty('disabled', true)
    expect(dialog.getByRole('button', { name: '加入病理会诊' })).toHaveProperty('disabled', true)
    expect(screen.queryByRole('button', { name: '签发申请' })).toBeNull()
  })

  it('shows the report and specimen, opens its slide and inserts a summary without a separate acknowledgement write', async () => {
    const calls = stubFetch(({ path }) => {
      if (path.endsWith('/pathology-services')) return Response.json(services)
      if (path === '/api/his/v1/imaging-studies/study-1') {
        return Response.json({ available: true, examCode: 'breast-slide-consultation', series: [], studyId: 'study-1' })
      }
      return new Response('{}', { status: 404 })
    })
    const onChanged = vi.fn()
    const onInsertSummary = vi.fn(() => 'inserted' as const)
    const user = userEvent.setup()
    renderPage(
      <Page
        onChanged={onChanged}
        onInsertSummary={onInsertSummary}
        state={{ draftVersion: 2, requests: [request({ report })] }}
      />,
    )

    const item = await screen.findByRole('region', { name: '申请详情' })
    expect(within(item).getByText('待查看')).toBeTruthy()
    expect(within(item).getByText(/第 1 版/)).toBeTruthy()
    expect(within(item).getByText('送检手术：乳房肿块切除术 · 2022-04-01')).toBeTruthy()
    expect(within(item).getByText('既往手术：乳房肿块切除术 · 2022-04-01；HE 染色切片 1 张')).toBeTruthy()
    expect(within(item).getByText('乳腺浸润性导管癌。原始资料未提供组织学分级。')).toBeTruthy()
    expect(within(item).getByText(/以下结果引自原始病理资料/)).toBeTruthy()
    expect(within(item).queryByRole('button', { name: '确认已阅' })).toBeNull()

    await user.click(within(item).getByRole('button', { name: '打开切片' }))
    await user.click(await within(item).findByRole('button', { name: '切片已显示' }))
    expect(within(item).queryByRole('button', { name: '确认已阅' })).toBeNull()
    expect(calls.some(call => call.method === 'POST')).toBe(false)
    expect(onChanged).not.toHaveBeenCalled()

    await user.click(within(item).getByRole('button', { name: '摘要插入病历' }))
    expect(onInsertSummary).toHaveBeenCalledWith(expect.objectContaining({ id: 'request-1' }), expect.objectContaining({ diagnosticReportId: 'report-1' }))
    expect(within(item).getByRole('status').textContent).toContain('已插入病历“辅助检查”')
  })

  it('offers retry and cancel for a consultation without a result and correction only to an administrator', async () => {
    const correctionRoleHeaders: Array<string | null> = []
    const failedRequest = request({ generationError: { code: 'PATHOLOGY_RESULT_UNAVAILABLE', message: 'unavailable' }, status: 'generation-failed' })
    const requests = [failedRequest, request({ id: 'request-2', report: { ...report, acknowledgement: { acknowledgedAt: report.issuedAt, acknowledgedBy: 'practitioner-1', id: 'acknowledgement-1' } }, status: 'acknowledged', version: 5 })]
    const calls = stubFetch(({ method, path }, headers) => {
      if (path === '/api/auth/context') return Response.json(actionSession)
      if (path === '/api/his/v1/doctor/cases/case-1') return Response.json(actionCase('pathology', requests))
      if (path.endsWith('/pathology-services')) return Response.json(services)
      if (path === '/api/auth/role') {
        throw new Error('Pathology report correction must not mutate shared session role')
      }
      if (method === 'POST' && path.endsWith('/actions/correct')) {
        const requestRoleId = headers.get('X-ClinMesh-Practitioner-Role')
        correctionRoleHeaders.push(requestRoleId)
        if (requestRoleId !== 'practitioner-role-administrator') {
          return Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: 'An administrator role is required' } }, { status: 403 })
        }
        return Response.json(commandResponse({
          diagnosticReportId: 'report-2',
          previousDiagnosticReportId: 'report-1',
          provenanceId: 'provenance-1',
          requestId: 'request-2',
          requestVersion: 6,
          status: 'reported',
        }))
      }
      if (method === 'POST') return Response.json({ ...commandResponse({ request: { ...failedRequest, generationError: undefined, status: 'in-progress', version: 5, taskVersion: '5' } }),
        effects: [{ kind: 'updated', reference: 'Task/task-1', versionId: '5' }] })
      return new Response('{}', { status: 404 })
    })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    renderPage(
      <>
        <Page
          actionContext={actionContext}
          canCorrect
          onChanged={onChanged}
          session={adminAsDoctorSession}
          state={{ draftVersion: 2, requests }}
        />
        <InvestigationOverview context={actionContext} detail={doctorCaseDetailSchema.parse(actionCase('pathology', requests))} locale="zh-CN" onRead={() => undefined} readOnly={false} />
      </>,
    )

    const failed = await screen.findByRole('region', { name: '申请详情' })
    expect(within(failed).getByText('未出结果')).toBeTruthy()
    expect(within(failed).getByText('本次会诊没有取得结果，未生成报告。可以重试，或取消该申请。')).toBeTruthy()
    // 失败原因的内部代码不显示给医生。
    expect(within(failed).queryByText(/PATHOLOGY_RESULT_UNAVAILABLE/)).toBeNull()
    expect(screen.getByRole('button', { name: '取消申请：乳腺切片病理会诊' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '重试：乳腺切片病理会诊' }))
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(0)
    await user.click(within(screen.getByRole('dialog', { name: '重试申请核对' })).getByRole('button', { name: '确认重试申请' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '重试申请结果' }).textContent).toContain('办理成功'))
    expect(calls.find(call => call.path.endsWith('/actions/retry'))).toEqual({ body: { expectedVersions: { 'Task/task-1': '4' }, input: { expectedRequestVersion: 4 } },
      method: 'POST', path: '/api/his/v1/pathology-requests/request-1/actions/retry' })

    const postCountBeforeCorrection = calls.filter(call => call.method === 'POST').length
    await user.click(screen.getByRole('button', { name: /乳腺切片病理会诊.*已复核/ }))
    const acknowledged = screen.getByRole('region', { name: '申请详情' })
    expect(within(acknowledged).getByText('已复核')).toBeTruthy()
    expect(within(acknowledged).queryByRole('button', { name: '确认已阅' })).toBeNull()
    await user.click(within(acknowledged).getByText('更正报告（管理员）'))
    await user.type(within(acknowledged).getByLabelText('报告内容修订号'), '2')
    await user.type(within(acknowledged).getByLabelText('更正原因'), '更正镜下所见措辞')
    const submitCorrectionBtn = within(acknowledged).getByRole('button', { name: '提交更正' })
    expect(submitCorrectionBtn.getAttribute('data-agent-confirm')).toBe('提交更正')
    await user.click(submitCorrectionBtn)
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(correctionRoleHeaders).toEqual(['practitioner-role-administrator'])
    expect(calls.filter(call => call.method === 'POST').slice(postCountBeforeCorrection)).toEqual([
      {
        body: {
          expectedVersions: { 'DiagnosticReport/report-1': '1' },
          input: { expectedRequestVersion: 5, reason: '更正镜下所见措辞', reportRevision: 2 },
        },
        method: 'POST',
        path: '/api/his/v1/pathology-requests/request-2/reports/report-1/actions/correct',
      },
    ])
  })

  it('keeps the page role intact and displays the error when pathology report correction fails', async () => {
    const correctionRoleHeaders: Array<string | null> = []
    const reportedRequest = request({ id: 'request-2', report, status: 'reported', version: 5 })
    const calls = stubFetch(({ method, path }, headers) => {
      if (path.endsWith('/pathology-services')) return Response.json(services)
      if (path === '/api/auth/role') {
        throw new Error('Pathology report correction must not mutate shared session role')
      }
      if (method === 'POST' && path.endsWith('/actions/correct')) {
        correctionRoleHeaders.push(headers.get('X-ClinMesh-Practitioner-Role'))
        return Response.json({ error: { code: 'CONFLICT', message: '病理报告版本已变更' } }, { status: 409 })
      }
      return new Response('{}', { status: 404 })
    })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    renderPage(
      <Page
        canCorrect
        onChanged={onChanged}
        session={adminAsDoctorSession}
        state={{ draftVersion: 2, requests: [reportedRequest] }}
      />,
    )

    const detail = await screen.findByRole('region', { name: '申请详情' })
    await user.click(within(detail).getByText('更正报告（管理员）'))
    await user.type(within(detail).getByLabelText('报告内容修订号'), '2')
    await user.type(within(detail).getByLabelText('更正原因'), '更正镜下所见措辞')
    await user.click(within(detail).getByRole('button', { name: '提交更正' }))

    expect(await within(detail).findByText('报告未更正')).toBeTruthy()
    expect(within(detail).getByRole('alert').textContent).toContain('当前业务状态或前置条件不满足')
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(correctionRoleHeaders).toEqual(['practitioner-role-administrator'])
    expect(calls.filter(call => call.method === 'POST')).toEqual([
      {
        body: {
          expectedVersions: { 'DiagnosticReport/report-1': '1' },
          input: { expectedRequestVersion: 5, reason: '更正镜下所见措辞', reportRevision: 2 },
        },
        method: 'POST',
        path: '/api/his/v1/pathology-requests/request-2/reports/report-1/actions/correct',
      },
    ])
  })
})
