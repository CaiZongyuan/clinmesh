// @vitest-environment jsdom
import '../../shell/workspace-catalogs.ts'
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { doctorCaseDetailSchema, type SessionContext, type PathologyRequest, type ImagingRequest, type ImagingServiceSnapshot } from '@clinmesh/contracts/his'
import { InvestigationOverview } from './investigation-overview.tsx'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImagingPage, useImagingViewState, type ImagingPageActions } from './imaging-page.tsx'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'
import { PluginRegistryProvider } from '../../shell/plugin-registry.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const ctService: ImagingServiceSnapshot = {
  outpatientBilling: { id: 'synthetic-price', version: 1, priceFen: 2500, currency: 'CNY', unit: '项目', source: 'synthetic-outpatient-investigation-2026-10-26-v1', effectiveOn: '2026-08-24' },
  applicability: '成人胸部疾病的评估与随访；不含增强扫描',
  bodySite: '胸部',
  code: 'CT-CHEST-PLAIN',
  department: '放射科',
  examCode: 'chest-ct-plain',
  id: 'imaging-chest-ct-plain',
  method: '平扫（不使用造影剂）',
  modality: 'CT',
  name: '胸部 CT 平扫',
  reportSections: ['technique', 'findings', 'impression'],
  version: 1,
}
const radiographService: ImagingServiceSnapshot = {
  ...ctService,
  code: 'DX-CHEST',
  examCode: 'chest-radiograph',
  id: 'imaging-chest-radiograph',
  method: 'X 线摄影',
  modality: 'DX',
  name: '胸片',
}

function request(overrides: Partial<ImagingRequest> = {}): ImagingRequest {
  return {
    id: 'request-1',
    indication: '咳嗽两周',
    previousReports: [],
    service: ctService,
    serviceRequestId: 'service-request-1',
    serviceRequestVersion: '2',
    status: 'reported',
    taskId: 'task-1',
    taskVersion: '4',
    version: 4,
    ...overrides,
  }
}

const report = {
  diagnosticReportId: 'report-1',
  diagnosticReportVersion: '1',
  examinedAt: '2026-06-01T10:00:00+08:00',
  findings: '右肺见一实性肿块（Im 85），长径约 31 mm，未见钙化。',
  impression: '右肺实性肿块，长径约 31 mm，建议结合临床进一步检查。',
  issuedAt: '2026-06-01T10:00:00+08:00',
  revisionNumber: 1,
  status: 'final' as const,
  studyId: 'study-1',
  technique: '胸部 CT 平扫，轴位。',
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

function stubFetch(handler: (call: Call, headers: Headers) => Response | Promise<Response>): Call[] {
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
  return {
    ...render(
      <QueryClientProvider client={client}>
        <PluginRegistryProvider enabledModules={['imaging-viewer']}>
          <OutpatientTestChangesetProvider
            initialChangeset={options?.initialChangeset ?? null}
            recorder={options?.recorder}
            subjectId="case-1"
          >
            {element}
          </OutpatientTestChangesetProvider>
        </PluginRegistryProvider>
      </QueryClientProvider>,
    ),
    client,
  }
}

/** 像医生工作台一样由调用方持有阅片状态。 */
function Page({ actionContext: batchContext, active = true, canCorrect = false, editDraft = false, locale = 'zh-CN', onChanged, onInsertSummary, onSelectRequest, readOnly = false, selectedReportId, session, state }: {
  actionContext?: typeof actionContext
  active?: boolean
  editDraft?: boolean
  locale?: WorkspaceLocale
  canCorrect?: boolean
  onChanged: ImagingPageActions['onChanged']
  onInsertSummary?: ImagingPageActions['onInsertSummary']
  onSelectRequest?: ((requestId: string) => void) | undefined
  readOnly?: boolean
  selectedReportId?: string | undefined
  session?: SessionContext | undefined
  state: Parameters<typeof ImagingPage>[0]['state']
}) {
  const view = useImagingViewState('case-1')
  return (
    <ImagingPage
      actionContext={batchContext}
      active={active}
      actions={{ canCorrect, onChanged, onInsertSummary, session, view }}
      caseId="case-1"
      elementId="imaging"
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

const services = { items: [{ available: true, service: ctService }, { available: false, service: radiographService }] }

describe('doctor imaging page', () => {
  beforeEach(() => {
    sessionStorage.clear()
    // jsdom 没有 canvas 与 ImageData；阅片器只需要能把一帧画上去。
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: () => undefined } as never)
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} })
  })
  afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('保存失败在行内明确提示并保留指征，成功重试后落盘且全程无弹窗', async () => {
    stubFetch(({ path }) => Response.json(path.endsWith('/imaging-services') ? { items: services.items.map(item => ({ ...item, available: true })) } : { items: [], cards: [], packs: [] }))
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 0, requests: [] }} />, { recorder })
    const user = userEvent.setup()

    // 1-click add from high-frequency matrix without opening any modal dialog
    await user.click(await screen.findByRole('button', { name: ctService.name }))
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

    const pending = within(screen.getByRole('region', { name: '待签批放射检查' }))
    const indicationInput = pending.getByRole('textbox', { name: `${ctService.name} 检查指征` })
    recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await user.clear(indicationInput)
    await user.type(indicationInput, '持续咳嗽待排肺部病变{Enter}')
    await waitFor(() => expect(pending.getAllByRole('alert').length).toBeGreaterThan(0))
    expect(indicationInput).toHaveProperty('value', '持续咳嗽待排肺部病变')

    await user.click(pending.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ serviceId: ctService.id, indication: '持续咳嗽待排肺部病变' }),
    ]))
  })

  it('continuously adds two independent imaging examinations directly into clinical-changeset without modal dialogs or sessionStorage', async () => {
    const calls = stubFetch(({ path }) => Response.json(path.endsWith('/imaging-services')
      ? { items: services.items.map(item => ({ ...item, available: true })) }
      : { items: [], cards: [], packs: [] }))
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 0, requests: [] }} />, { recorder })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: ctService.name }))
    await user.click(screen.getByRole('button', { name: radiographService.name }))
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

    const pending = within(screen.getByRole('region', { name: '待签批放射检查' }))
    const ctInput = pending.getByRole('textbox', { name: `${ctService.name} 检查指征` })
    await user.clear(ctInput)
    await user.type(ctInput, '持续咳嗽，排查肺部病变{Enter}')
    const dxInput = pending.getByRole('textbox', { name: `${radiographService.name} 检查指征` })
    await user.clear(dxInput)
    await user.type(dxInput, '胸痛，核对胸部情况{Enter}')

    expect(pending.getByText('胸部 CT 平扫')).toBeTruthy()
    expect(pending.getByDisplayValue('持续咳嗽，排查肺部病变')).toBeTruthy()
    expect(pending.getByText('胸片')).toBeTruthy()
    expect(pending.getByDisplayValue('胸痛，核对胸部情况')).toBeTruthy()
    expect(pending.getByText('放射科 ×2')).toBeTruthy()
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(2)
    expect(Object.keys(sessionStorage)).toEqual([])
    expect(calls.every(call => call.method === 'GET')).toBe(true)

    await user.click(pending.getByRole('button', { name: '移除 胸部 CT 平扫' }))
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(1)
    await user.click(pending.getByRole('button', { name: '清空待签批' }))
    expect(recorder.current?.edits.at(-1)).toEqual([
      { groupKind: 'investigation-batch', investigationKind: 'imaging', action: 'discard-group' },
    ])
  })

  it('enforces the eight-item cap inline via autocomplete without losing the ninth search input', async () => {
    const directory = Array.from({ length: 9 }, (_, index) => ({ available: true, service: { ...ctService, id: `imaging-${index}`, name: `合成检查${index}` } }))
    stubFetch(({ path }) => Response.json(path.endsWith('/imaging-services') ? { items: directory } : { items: [], cards: [], packs: [] }))
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 0, requests: [] }} />, { recorder })
    const user = userEvent.setup()

    for (let index = 0; index < 8; index += 1) {
      await user.click(await screen.findByRole('button', { name: `合成检查${index}` }))
    }
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(8)

    const addInput = screen.getByRole('combobox', { name: '搜索并添加放射检查' })
    await user.click(addInput)
    await user.type(addInput, '合成检查8')
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加放射检查' })
    await user.click(within(listbox).getByRole('option', { name: /合成检查8/ }))
    expect(screen.getByRole('alert').textContent).toContain('最多保留 8 项')
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(8)
  })

  it('displays assistant list-add imaging draft rows with adopt and dismiss controls', async () => {
    stubFetch(({ path }) => Response.json(path.endsWith('/imaging-services') ? services : { items: [], cards: [], packs: [] }))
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
        groupId: 'grp-img-1',
        groupKind: 'investigation-batch',
        investigationKind: 'imaging',
        orderAction: null,
        stepNo: 1,
        createdSeq: 1,
        status: 'draft',
        payload: {},
        lockedFieldPaths: [],
        agentDrafts: [{
          draftId: 'draft-img-1',
          fieldPath: 'investigation.items[img-agent-1]',
          kind: 'list-add',
          rowId: 'img-agent-1',
          value: { rowId: 'img-agent-1', serviceId: ctService.id, indication: '助手建议胸部 CT 排查肺结节' },
          turnId: 'turn-img-1',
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
    renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 0, requests: [] }} />, { initialChangeset, recorder })
    const user = userEvent.setup()

    const pending = within(screen.getByRole('region', { name: '待签批放射检查' }))
    expect(await pending.findByText('胸部 CT 平扫')).toBeTruthy()
    expect(pending.getByText('助手建议胸部 CT 排查肺结节')).toBeTruthy()
    await user.click(pending.getByRole('button', { name: '加入' }))
    expect(recorder.current?.adoptions).toEqual([{ scope: 'entry', groupId: 'grp-img-1', draftId: 'draft-img-1' }])
  })

  it('keeps inline search filter, unavailable disabling, indication length check and English inline grid working cleanly', async () => {
    stubFetch(({ path }) => Response.json(path.endsWith('/imaging-services') ? services : { items: [], cards: [], packs: [] }))
    const { unmount } = renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 0, requests: [] }} />)
    const user = userEvent.setup()

    // Unavailable imaging service is excluded from quick strip and disabled with explicit reason in autocomplete
    expect(document.querySelector('[data-investigation-matrix]')).toBeNull()
    const addInput = screen.getByRole('combobox', { name: '搜索并添加放射检查' })
    await user.click(addInput)
    const initialListbox = await screen.findByRole('listbox', { name: '搜索并添加放射检查' })
    expect(within(initialListbox).getByRole('option', { name: new RegExp(`^${radiographService.name}`) }).getAttribute('aria-disabled')).toBe('true')
    await user.type(addInput, 'CT')
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加放射检查' })
    expect(within(listbox).queryByRole('option', { name: /^胸片/ })).toBeNull()
    await user.click(within(listbox).getByRole('option', { name: /^胸部 CT 平扫/ }))

    const pending = within(screen.getByRole('region', { name: '待签批放射检查' }))
    expect(pending.getAllByText(/¥25\.00/).length).toBeGreaterThanOrEqual(1)
    const indInput = pending.getByRole('textbox', { name: `${ctService.name} 检查指征` })
    await user.clear(indInput)
    await user.type(indInput, '咳{Enter}')
    expect(pending.getByRole('alert').textContent).toContain('检查指征至少填写 2 个字')
    await user.type(indInput, '嗽两周{Enter}')
    expect(pending.getByDisplayValue('咳嗽两周')).toBeTruthy()
    unmount()

    renderPage(<Page locale="en-US" onChanged={() => undefined} state={{ draftVersion: 0, requests: [] }} />)
    const enAddInput = await screen.findByRole('combobox', { name: 'Search and add imaging examination' })
    await user.click(enAddInput)
    const enList = await screen.findByRole('listbox', { name: 'Search and add imaging examination' })
    await user.click(within(enList).getByRole('option', { name: /^胸部 CT 平扫/ }))
    const enPending = within(screen.getByRole('region', { name: 'Pending imaging examinations' }))
    expect(enPending.getByText('胸部 CT 平扫')).toBeTruthy()
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
  })

  it('does not expose add controls in read-only mode', () => {
    const calls = stubFetch(() => Response.json(services))
    renderPage(<Page readOnly onChanged={() => undefined} state={{ draftVersion: 0, requests: [] }} />)
    expect(screen.queryByRole('combobox', { name: '搜索并添加放射检查' })).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('shows only the selected request report without high-frequency matrix, and changes detail from the request list', async () => {
    stubFetch(() => Response.json(services))
    const user = userEvent.setup()
    renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 0, requests: [
      request({ report }),
      request({ id: 'request-2', service: radiographService, report: { ...report, diagnosticReportId: 'report-2', impression: '胸片报告结论。' } }),
    ] }} />)

    expect(await screen.findByText(report.impression)).toBeTruthy()
    expect(screen.getByText(/第 1 版/)).toBeTruthy()
    expect(screen.queryByText('胸片报告结论。')).toBeNull()
    expect(document.querySelector('[data-investigation-matrix]')).toBeNull()
    expect(screen.queryByRole('button', { name: /高频勾选板/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: /胸片.*待查看/ }))
    expect(screen.getByText('胸片报告结论。')).toBeTruthy()
    expect(screen.queryByText(report.impression)).toBeNull()
  })

  it('keeps existing reports and single-track inline grid available independently of legacy recommendations', async () => {
    stubFetch(({ path }) => Response.json(path.endsWith('/imaging-services') ? services : { items: [], cards: [], packs: [] }))
    const user = userEvent.setup()
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 1, requests: [request({ report })] }} />, { recorder })
    expect(screen.getByText(report.impression)).toBeTruthy()
    const addInput = screen.getByRole('combobox', { name: '搜索并添加放射检查' })
    await user.click(addInput)
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加放射检查' })
    await user.click(within(listbox).getByRole('option', { name: /胸部 CT 平扫/ }))
    const pending = within(screen.getByRole('region', { name: '待签批放射检查' }))
    const indInput = pending.getByRole('textbox', { name: `${ctService.name} 检查指征` })
    await user.clear(indInput)
    await user.type(indInput, '人工核对后排查肺部病变{Enter}')
    expect(screen.getByText(report.impression)).toBeTruthy()
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(1)
  })

  it('keeps report history collapsed until navigation targets an earlier report version', async () => {
    stubFetch(() => Response.json(services))
    const previousReport = { ...report, diagnosticReportId: 'report-old', impression: '旧版报告结论。' }
    function ReportNavigationPage() {
      const [selectedReportId, setSelectedReportId] = useState<string>()
      return <>
        <button onClick={() => setSelectedReportId('report-old')}>跳转历史报告</button>
        <Page onChanged={() => undefined} selectedReportId={selectedReportId} state={{ draftVersion: 0, requests: [request({
          previousReports: [previousReport],
          report: { ...report, revisionNumber: 2, revisionOfDiagnosticReportId: 'report-old', revisionReason: '复核报告内容' },
        })] }} />
      </>
    }
    const user = userEvent.setup()
    renderPage(<ReportNavigationPage />)

    const history = screen.getByText('历史报告 · 1').closest('details')!
    expect(history.open).toBe(false)
    await user.click(screen.getByRole('button', { name: '跳转历史报告' }))
    expect(history.open).toBe(true)
    expect(within(history).getByText('旧版报告结论。')).toBeTruthy()
    expect(screen.getByText(/第 2 版，更正原因：复核报告内容/)).toBeTruthy()
  })

  it('opens images from the request details without a separate acknowledgement write', async () => {
    const calls = stubFetch(({ path }) => {
      if (path.endsWith('/imaging-services')) return Response.json(services)
      if (path === '/api/his/v1/imaging-studies/study-1') {
        return Response.json({
          available: true,
          examCode: 'chest-ct-plain',
          series: [{
            frames: [{ blocks: [{ length: 4, rowCount: 1, rowStart: 0 }], columns: 2, pixelSpacingMm: [1, 1], positionMm: 0, rows: 1 }],
            kind: 'frame-stack',
            modality: 'CT',
            pixelFormat: 'int16',
            valueUnit: 'hu',
          }],
          studyId: 'study-1',
        })
      }
      if (path.includes('/blocks/')) return new Response(new Uint8Array(new Int16Array([-600, 40]).buffer))
      return new Response('{}', { status: 404 })
    })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    renderPage(
      <Page
        onChanged={onChanged}
        state={{ draftVersion: 2, requests: [request({ report })] }}
      />,
    )

    const item = (await within(screen.getByRole('region', { name: '放射申请详情' })).findByText('胸部 CT 平扫')).closest('li')!
    expect(within(item).getByText('右肺实性肿块，长径约 31 mm，建议结合临床进一步检查。')).toBeTruthy()
    expect(within(item).queryByRole('button', { name: '确认已阅' })).toBeNull()
    expect(calls.some(call => call.path.includes('/imaging-studies/'))).toBe(false)

    await user.click(within(item).getByRole('button', { name: '打开影像' }))
    await waitFor(() => expect(calls.map(call => call.path)).toContain('/api/his/v1/imaging-studies/study-1/series/0/frames/0/blocks/0'))
    expect(within(item).queryByRole('button', { name: '确认已阅' })).toBeNull()
    expect(calls.some(call => call.method === 'POST')).toBe(false)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('does not load or mark images as shown while the imaging category is inactive', async () => {
    const calls = stubFetch(({ path }) => path.endsWith('/imaging-services')
      ? Response.json(services)
      : Response.json({ available: false, examCode: 'chest-ct-plain', series: [], studyId: 'study-1' }))
    const user = userEvent.setup()
    renderPage(<Page active={false} onChanged={() => undefined} state={{ draftVersion: 0, requests: [request({ report })] }} />)

    const detail = screen.getByRole('region', { name: '放射申请详情' })
    await user.click(within(detail).getByRole('button', { name: '打开影像' }))
    expect(calls.some(call => call.path.includes('/imaging-studies/'))).toBe(false)
    expect(within(detail).queryByRole('button', { name: '确认已阅' })).toBeNull()
  })

  it('retains the unavailable-study explanation after reopening without a separate acknowledgement write', async () => {
    let available = true
    stubFetch(({ path }) => {
      if (path.endsWith('/imaging-services')) return Response.json(services)
      if (path === '/api/his/v1/imaging-studies/study-1') {
        return Response.json(available
          ? {
              available: true,
              examCode: 'chest-ct-plain',
              series: [{
                frames: [{ blocks: [{ length: 4, rowCount: 1, rowStart: 0 }], columns: 2, pixelSpacingMm: [1, 1], positionMm: 0, rows: 1 }],
                kind: 'frame-stack',
                modality: 'CT',
                pixelFormat: 'int16',
                valueUnit: 'hu',
              }],
              studyId: 'study-1',
            }
          : { available: false, examCode: 'chest-ct-plain', series: [], studyId: 'study-1' })
      }
      if (path.includes('/blocks/')) return new Response(new Uint8Array(new Int16Array([-600, 40]).buffer))
      return new Response('{}', { status: 404 })
    })
    const user = userEvent.setup()
    renderPage(<Page onChanged={() => undefined} state={{ draftVersion: 2, requests: [request({ report })] }} />)

    const item = (await within(screen.getByRole('region', { name: '放射申请详情' })).findByText('胸部 CT 平扫')).closest('li')!
    await user.click(within(item).getByRole('button', { name: '打开影像' }))
    await within(item).findByRole('button', { name: '收起影像' })

    // 重新打开时检查报告像素已不可读：此前显示过也不能再确认已阅。
    available = false
    await user.click(within(item).getByRole('button', { name: '收起影像' }))
    await user.click(within(item).getByRole('button', { name: '打开影像' }))
    expect(await within(item).findByText(/影像暂不可用/)).toBeTruthy()
    expect(within(item).queryByRole('button', { name: '确认已阅' })).toBeNull()
  })

  it('inserts the report summary on request and lets an administrator reissue the report from a reviewed revision', async () => {
    const roleHeaders: Array<string | null> = []
    const calls = stubFetch(({ method, path }, headers) => {
      if (path.endsWith('/imaging-services')) return Response.json(services)
      if (path === '/api/auth/role') {
        throw new Error('Imaging report correction must not mutate shared session role')
      }
      if (method === 'POST' && path.endsWith('/actions/correct')) {
        const requestRoleId = headers.get('X-ClinMesh-Practitioner-Role')
        roleHeaders.push(requestRoleId)
        if (requestRoleId !== 'practitioner-role-administrator') {
          return Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: 'An administrator role is required' } }, { status: 403 })
        }
        return Response.json(commandResponse({
          diagnosticReportId: 'report-2',
          previousDiagnosticReportId: 'report-1',
          provenanceId: 'provenance-2',
          requestId: 'request-1',
          requestVersion: 5,
          status: 'reported',
        }))
      }
      return new Response('{}', { status: 404 })
    })
    const onChanged = vi.fn()
    const onInsertSummary = vi.fn<NonNullable<ImagingPageActions['onInsertSummary']>>()
      .mockReturnValueOnce('inserted')
      .mockReturnValueOnce('duplicate')
    const user = userEvent.setup()
    renderPage(
      <Page
        canCorrect
        onChanged={onChanged}
        onInsertSummary={onInsertSummary}
        session={adminAsDoctorSession}
        state={{ draftVersion: 2, requests: [request({ report })] }}
      />,
    )

    const item = (await within(screen.getByRole('region', { name: '放射申请详情' })).findByText('胸部 CT 平扫')).closest('li')!
    await user.click(within(item).getByRole('button', { name: '摘要插入病历' }))
    expect(within(item).getByRole('status').textContent).toContain('已插入病历“辅助检查”')
    await user.click(within(item).getByRole('button', { name: '摘要插入病历' }))
    expect(within(item).getByRole('status').textContent).toContain('未重复插入')
    expect(onInsertSummary).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'request-1' }), report)

    await user.click(within(item).getByText('更正报告（管理员）'))
    const submit = within(item).getByRole('button', { name: '提交更正' }) as HTMLButtonElement
    expect(submit.getAttribute('data-agent-confirm')).toBe('提交更正')
    expect(submit.disabled).toBe(true)
    await user.type(within(item).getByLabelText('报告内容修订号'), '2')
    await user.type(within(item).getByLabelText('更正原因'), '报告内容已重新核对')
    await user.click(submit)
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(within(item).queryByText('报告未更正')).toBeNull()
    expect(roleHeaders).toEqual(['practitioner-role-administrator'])
    expect(calls.filter(call => call.method === 'POST')).toEqual([
      {
        body: {
          expectedVersions: { 'DiagnosticReport/report-1': '1' },
          input: { expectedRequestVersion: 4, reason: '报告内容已重新核对', reportRevision: 2 },
        },
        method: 'POST',
        path: '/api/his/v1/imaging-requests/request-1/reports/report-1/actions/correct',
      },
    ])
  })

  it('keeps the page role intact and displays the error when imaging report correction fails', async () => {
    const roleHeaders: Array<string | null> = []
    const calls = stubFetch(({ method, path }, headers) => {
      if (path.endsWith('/imaging-services')) return Response.json(services)
      if (path === '/api/auth/role') {
        throw new Error('Imaging report correction must not mutate shared session role')
      }
      if (method === 'POST' && path.endsWith('/actions/correct')) {
        roleHeaders.push(headers.get('X-ClinMesh-Practitioner-Role'))
        return Response.json({ error: { code: 'CONFLICT', message: '报告版本已过期' } }, { status: 409 })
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
        state={{ draftVersion: 2, requests: [request({ report })] }}
      />,
    )

    const item = (await within(screen.getByRole('region', { name: '放射申请详情' })).findByText('胸部 CT 平扫')).closest('li')!
    await user.click(within(item).getByText('更正报告（管理员）'))
    await user.type(within(item).getByLabelText('报告内容修订号'), '2')
    await user.type(within(item).getByLabelText('更正原因'), '报告内容已重新核对')
    await user.click(within(item).getByRole('button', { name: '提交更正' }))

    expect(await within(item).findByText('报告未更正')).toBeTruthy()
    expect(within(item).getByRole('alert').textContent).toContain('当前业务状态或前置条件不满足')
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(roleHeaders).toEqual(['practitioner-role-administrator'])
    expect(calls.filter(call => call.method === 'POST').map(call => ({ body: call.body, path: call.path }))).toEqual([
      {
        body: {
          expectedVersions: { 'DiagnosticReport/report-1': '1' },
          input: { expectedRequestVersion: 4, reason: '报告内容已重新核对', reportRevision: 2 },
        },
        path: '/api/his/v1/imaging-requests/request-1/reports/report-1/actions/correct',
      },
    ])
  })

  it('displays permission error when administrator header role is rejected by server', async () => {
    const roleHeaders: Array<string | null> = []
    const calls = stubFetch(({ method, path }, headers) => {
      if (path.endsWith('/imaging-services')) return Response.json(services)
      if (path === '/api/auth/role') {
        throw new Error('Imaging report correction must not mutate shared session role')
      }
      if (method === 'POST' && path.endsWith('/actions/correct')) {
        roleHeaders.push(headers.get('X-ClinMesh-Practitioner-Role'))
        return Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: '无法使用管理员岗位' } }, { status: 403 })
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
        state={{ draftVersion: 2, requests: [request({ report })] }}
      />,
    )

    const item = (await within(screen.getByRole('region', { name: '放射申请详情' })).findByText('胸部 CT 平扫')).closest('li')!
    await user.click(within(item).getByText('更正报告（管理员）'))
    await user.type(within(item).getByLabelText('报告内容修订号'), '2')
    await user.type(within(item).getByLabelText('更正原因'), '报告内容已重新核对')
    await user.click(within(item).getByRole('button', { name: '提交更正' }))

    expect(await within(item).findByText('报告未更正')).toBeTruthy()
    expect(within(item).getByRole('alert').textContent).toContain('请切换到有权限的岗位后重试')
    expect(roleHeaders).toEqual(['practitioner-role-administrator'])
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
  })

  it('rejects locally without sending a request when session has no administrator role', async () => {
    const calls = stubFetch(({ path }) => {
      if (path.endsWith('/imaging-services')) return Response.json(services)
      return new Response('{}', { status: 404 })
    })
    const doctorOnlySession: SessionContext = {
      ...adminAsDoctorSession,
      availableRoles: adminAsDoctorSession.availableRoles.filter(role => role.code !== 'administrator'),
    }
    const onChanged = vi.fn()
    const user = userEvent.setup()
    renderPage(
      <Page
        canCorrect
        onChanged={onChanged}
        session={doctorOnlySession}
        state={{ draftVersion: 2, requests: [request({ report })] }}
      />,
    )

    const item = (await within(screen.getByRole('region', { name: '放射申请详情' })).findByText('胸部 CT 平扫')).closest('li')!
    await user.click(within(item).getByText('更正报告（管理员）'))
    await user.type(within(item).getByLabelText('报告内容修订号'), '2')
    await user.type(within(item).getByLabelText('更正原因'), '报告内容已重新核对')
    await user.click(within(item).getByRole('button', { name: '提交更正' }))

    expect(await within(item).findByText('报告未更正')).toBeTruthy()
    expect(within(item).getByRole('alert').textContent).toContain('请切换到有权限的岗位后重试')
    expect(calls.filter(call => call.method === 'POST')).toEqual([])
  })

  it('keeps unavailable reports readable without a separate acknowledgement write and offers recovery for a failed examination', async () => {
    const failedRequest = request({ generationError: { code: 'IMAGING_RESULT_UNAVAILABLE', message: 'The imaging result is not available for this examination' },
      id: 'request-2', service: radiographService, status: 'generation-failed', taskVersion: '5', version: 4 })
    const requests = [request({ report }), failedRequest]
    const calls = stubFetch(({ method, path }) => {
      if (path === '/api/auth/context') return Response.json(actionSession)
      if (path === '/api/his/v1/doctor/cases/case-1') return Response.json(actionCase('imaging', requests))
      if (path.endsWith('/imaging-services')) return Response.json(services)
      if (path === '/api/his/v1/imaging-studies/study-1') return Response.json({ available: false, examCode: 'chest-ct-plain', series: [], studyId: 'study-1' })
      if (method === 'POST') return Response.json({ ...commandResponse({ request: { ...failedRequest, generationError: undefined, status: 'in-progress', version: 5, taskVersion: '6' } }),
        effects: [{ kind: 'updated', reference: 'Task/task-1', versionId: '6' }] })
      return new Response('{}', { status: 404 })
    })
    const user = userEvent.setup()
    renderPage(<><Page actionContext={actionContext} onChanged={() => undefined} state={{ draftVersion: 4, requests }} /><InvestigationOverview context={actionContext} detail={doctorCaseDetailSchema.parse(actionCase('imaging', requests))} locale="zh-CN" onRead={() => undefined} readOnly={false} /></>)
    const reported = (await within(screen.getByRole('region', { name: '放射申请详情' })).findByText('胸部 CT 平扫')).closest('li')!
    await user.click(within(reported).getByRole('button', { name: '打开影像' }))
    expect(await within(reported).findByText(/影像暂不可用/)).toBeTruthy()
    expect(within(reported).queryByRole('button', { name: '确认已阅' })).toBeNull()
    expect(within(reported).getByText('右肺见一实性肿块（Im 85），长径约 31 mm，未见钙化。')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /胸片.*未出结果/ }))
    const failed = within(screen.getByRole('region', { name: '放射申请详情' })).getByText('胸片').closest('li')!
    expect(within(failed).getByText(/没有取得结果/)).toBeTruthy()
    expect(within(failed).queryByText(/IMAGING_RESULT_UNAVAILABLE/)).toBeNull()
    expect(screen.getByRole('button', { name: '取消申请：胸片' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '重试：胸片' }))
    const preview = within(screen.getByRole('dialog', { name: '重试申请核对' }))
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(0)
    await user.click(preview.getByRole('button', { name: '确认重试申请' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '重试申请结果' }).textContent).toContain('办理成功'))
    expect(calls.filter(call => call.method === 'POST')).toEqual([{ body: { expectedVersions: { 'Task/task-1': '5' }, input: { expectedRequestVersion: 4 } },
      method: 'POST', path: '/api/his/v1/imaging-requests/request-2/actions/retry' }])
  })})
