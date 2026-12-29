// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { doctorCaseDetailSchema, type SessionContext } from '@clinmesh/contracts/his'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'
import { afterEach, expect, it, vi } from 'vitest'
import { OutpatientRecordReferenceStrip } from './outpatient-record-reference-strip.tsx'

const session: SessionContext = {
  actor: {
    actorId: 'actor-doctor',
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    scenarioRunId: 'run-1',
    practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor',
    organizationId: 'organization-outpatient',
    locationId: 'location-outpatient',
    roleCode: 'outpatient-doctor',
  },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' },
  availableRoles: [],
}

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const CASE_STRIP_CLEAN = 'bbbb1111-1111-4111-8111-111111111111'
const FACT_CHEST = '22222222-2222-4222-8222-222222222222'
const FACT_HTN = '33333333-3333-4333-8333-333333333333'

function makeDetail(withReport: boolean) {
  return doctorCaseDetailSchema.parse({
    registrationNumber: 'MZ-2026-0001',
    allergies: [],
    caseId: withReport ? 'case-strip-full' : CASE_STRIP_CLEAN,
    encounter: { id: 'encounter-1', versionId: '1' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'task-case-1',
    taskVersion: '1',
    laboratoryRequests: withReport
      ? {
          draftVersion: 0,
          reportingSupported: true,
          requests: [{
            id: 'request-1',
            catalogItemId: 'service-1',
            indicationCode: 'clinical-evaluation',
            serviceRequestId: 'service-request-1',
            serviceRequestVersion: '1',
            taskId: 'task-1',
            taskVersion: '1',
            status: 'reported',
            version: 1,
            report: {
              conclusion: '血脂偏高，建议结合临床评估。',
              diagnosticReportId: 'report-1',
              diagnosticReportVersion: '1',
              issuedAt: '2026-10-10T10:00:00+08:00',
              revisionNumber: 1,
              specimenId: 'specimen-1',
              status: 'final',
              results: [{
                code: 'LDL-C',
                display: '低密度脂蛋白胆固醇',
                interpretation: 'high',
                observationId: 'observation-1',
                referenceRange: { low: 0, high: 3.4, text: '0–3.4' },
                unit: { code: 'mmol/L', display: 'mmol/L', system: 'http://unitsofmeasure.org' },
                value: 4.5,
              }],
            },
          }],
        }
      : { draftVersion: 0, reportingSupported: true, requests: [] },
  })
}

const sampleHandoff: PrevisitHandoff = {
  version: 1,
  method: 'reception',
  reviewed: false,
  handedAt: '2026-12-16T09:31:00+08:00',
  organized: true,
  chiefComplaint: '活动后胸闷两周',
  summary: '自述近 2 周快走或爬楼后胸口发闷，休息可缓解。',
  questions: ['是否是心脏的问题'],
  priority: { at: '2026-12-16T09:21:00+08:00', quote: '现在胸口压得特别厉害，一身冷汗' },
  messages: [
    { sessionId: SESSION_ID, turn: 1, text: '最近两周爬楼胸闷，休息缓解。', at: '2026-12-16T09:14:00+08:00' },
    { sessionId: SESSION_ID, turn: 2, text: '现在胸口压得特别厉害，一身冷汗', at: '2026-12-16T09:21:00+08:00' },
  ],
  unasked: [],
  visitFacts: {
    version: 1,
    clues: [],
    facts: [
      {
        factId: FACT_CHEST,
        version: 1,
        subject: 'self',
        concept: 'symptom.chest-discomfort',
        status: 'present',
        q: {},
        time: null,
        sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '爬楼胸闷' }],
        revisions: [],
      },
      {
        factId: FACT_HTN,
        version: 1,
        subject: 'self',
        concept: 'history.hypertension',
        status: 'absent',
        q: {},
        time: null,
        sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '平时没有高血压' }],
        revisions: [],
      },
    ],
  },
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('默认全部收起为单行参考条，透出关键状态徽标，互斥切换抽屉并保持本院既往惰性加载', async () => {
  const historyCalls: string[] = []
  const onOpenReport = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/previsit')) {
      return Response.json({ sessions: [], handoff: sampleHandoff })
    }
    if (url.pathname.endsWith('/external-documents')) {
      return Response.json({
        documents: [{
          documentId: '77777777-7777-4777-8777-777777777777',
          patientId: 'patient-1',
          version: 1,
          title: '外院冠脉 CTA 文字报告',
          institution: '明州市中心医院',
          date: '2026-12-13',
          source: 'patient-upload',
          mediaType: 'application/json',
          uploadedAt: '2026-12-16T09:22:00.000Z',
          size: 512,
          supplements: null,
          available: true,
          accepted: [],
        }],
      })
    }
    if (url.pathname.endsWith('/history')) {
      historyCalls.push(url.pathname)
      return Response.json({
        source: 'local-completed',
        availability: 'available',
        coverage: 'current-patient-responsible-doctor',
        items: [{
          source: 'local-completed',
          entryId: 'previous-outpatient',
          resourceType: 'Encounter',
          clinicalDate: '2026-08-19T10:00:00+08:00',
          title: '门诊完诊记录',
        }],
        total: 1,
        page: 1,
        pageSize: 10,
      })
    }
    if (url.pathname.endsWith('/clinical-fact-ledger')) {
      return Response.json({
        trace: { hospitalId: 'test', evaluatedAsOf: '2026-10-10T10:00:00+08:00', mappingVersion: '1' },
        patientId: 'patient-1',
        subjectId: 'case-strip-full',
        subjectKind: 'outpatient',
        includeSuperseded: false,
        facts: [],
        summary: {
          totalFacts: 0,
          eligibleCount: 0,
          suspiciousCount: 0,
          conflictCount: 0,
          externalUnverifiedCount: 0,
          verifiedExternalCount: 0,
          expiredCount: 0,
          supersededCount: 0,
          notAskedCount: 0,
        },
      })
    }
    return Response.json({})
  }))

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <OutpatientRecordReferenceStrip
        activeSection="record"
        clinicalReadOnly={false}
        detail={makeDetail(true)}
        locale="zh-CN"
        onOpenReport={onOpenReport}
        previsit={{ session, canWrite: true, completed: false }}
        revision="rev-1"
        scope="scope-strip-1"
      />
    </QueryClientProvider>,
  )

  const previsitTrigger = await screen.findByRole('button', { name: /诊前交接/ })
  const reportTrigger = screen.getByRole('button', { name: /复诊摘要/ })
  const historyTrigger = screen.getByRole('button', { name: /^本院既往/ })

  // 全部默认收起，抽屉均未展开
  expect(reportTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(previsitTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(historyTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('region', { name: '复诊摘要' })).toBeNull()
  expect(screen.queryByRole('region', { name: '诊前交接' })).toBeNull()
  expect(screen.queryByRole('region', { name: '本院既往诊疗（门诊与已出院住院）' })).toBeNull()

  // 收起态保留核心状态徽标与非零计数，不显示零计数项
  expect(reportTrigger.textContent).toContain('1 份')
  expect(reportTrigger.textContent).toContain('1 待查看')
  expect(previsitTrigger.textContent).toContain('存在 1')
  expect(previsitTrigger.textContent).toContain('否认 1')
  expect(previsitTrigger.textContent).not.toContain('不详')
  expect(previsitTrigger.textContent).not.toContain('未问及')
  expect(previsitTrigger.textContent).toContain('优先')
  expect(previsitTrigger.textContent).toContain('患者未核对')
  expect(previsitTrigger.textContent).toContain('资料待核验')

  // 未展开本院既往前零请求
  expect(historyCalls).toEqual([])

  // 展开复诊摘要并点击报告直达
  fireEvent.click(reportTrigger)
  const reportDrawer = screen.getByRole('region', { name: '复诊摘要' })
  expect(reportTrigger.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(within(reportDrawer).getByRole('button', { name: /低密度脂蛋白胆固醇/ }))
  expect(onOpenReport).toHaveBeenCalledWith('laboratory', 'request-1', 'report-1')

  // 互斥切换到诊前交接：复诊摘要自动收起
  fireEvent.click(previsitTrigger)
  expect(reportTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('region', { name: '复诊摘要' })).toBeNull()
  const handoffDrawer = await screen.findByRole('region', { name: '诊前交接' })
  expect(handoffDrawer.textContent).toContain('活动后胸闷两周')

  // 互斥切换到本院既往：此时才发起 /history 懒加载
  fireEvent.click(historyTrigger)
  expect(previsitTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('region', { name: '诊前交接' })).toBeNull()
  const historyDrawer = screen.getByRole('region', { name: '本院既往诊疗（门诊与已出院住院）' })
  await within(historyDrawer).findByRole('button', { name: /门诊完诊记录/ })
  await waitFor(() => expect(historyCalls).toEqual(['/api/his/v1/doctor/cases/case-strip-full/history']))

  // 抽屉内不再重复放收起按钮，再次点击顶部胶囊关闭
  expect(within(historyDrawer).queryByRole('button', { name: '收起' })).toBeNull()
  fireEvent.click(historyTrigger)
  expect(historyTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('region', { name: '本院既往诊疗（门诊与已出院住院）' })).toBeNull()
})

it('无预问诊仅含诊中事实时支持统一折叠收起，点击芯片仍打开诊中原话浮窗', async () => {
  const quote = '走快了胸口像压了块石头。'
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    if (url.endsWith('/visit-facts')) {
      return Response.json({
        version: 1,
        clues: [],
        facts: [{
          factId: FACT_CHEST,
          version: 1,
          concept: 'symptom.chest-discomfort',
          subject: 'self',
          status: 'present',
          time: null,
          q: {},
          revisions: [],
          sources: [{ kind: 'patient', sessionId: CASE_STRIP_CLEAN, turn: 2, quote }],
        }],
      })
    }
    return Response.json({ sessions: [] })
  }))

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <OutpatientRecordReferenceStrip
        activeSection="record"
        clinicalReadOnly={false}
        detail={makeDetail(false)}
        locale="zh-CN"
        onOpenReport={vi.fn()}
        previsit={{
          session,
          canWrite: true,
          completed: false,
          consultationTurns: [{ speaker: 'patient', source: 'patient-in-person', kind: 'text', sequence: 2, messageText: quote }],
        }}
        revision="rev-2"
        scope="scope-strip-2"
      />
    </QueryClientProvider>,
  )

  const factsTrigger = await screen.findByRole('button', { name: /诊中事实/ })
  expect(factsTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(factsTrigger.textContent).toContain('存在 1')
  expect(screen.queryByRole('region', { name: '诊中事实' })).toBeNull()

  fireEvent.click(factsTrigger)
  const drawer = screen.getByRole('region', { name: '诊中事实' })
  fireEvent.click(within(drawer).getByRole('button', { name: /诊中/ }))
  const dialog = await screen.findByRole('dialog', { name: /诊中原话/ })
  expect(dialog.textContent).toContain(quote)
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))

  expect(within(drawer).queryByRole('button', { name: '收起' })).toBeNull()
  fireEvent.click(factsTrigger)
  expect(screen.queryByRole('region', { name: '诊中事实' })).toBeNull()
})

it('只读且无报告无交接时不渲染空参考条占位', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <OutpatientRecordReferenceStrip
        activeSection="record"
        clinicalReadOnly={true}
        detail={makeDetail(false)}
        locale="zh-CN"
        onOpenReport={vi.fn()}
        previsit={undefined}
        revision="rev-3"
        scope="scope-strip-3"
      />
    </QueryClientProvider>,
  )
  expect(screen.queryByRole('region', { name: '病历参考资料' })).toBeNull()
})

it('同病例切签卸载重挂记住展开项、切换病例自动重置全收起，且已查看报告隐藏零待查看徽标', () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    trace: { hospitalId: 'test', evaluatedAsOf: '2026-10-10T10:00:00+08:00', mappingVersion: '1' },
    patientId: 'patient-1',
    subjectId: 'case-strip-viewed',
    subjectKind: 'outpatient',
    includeSuperseded: false,
    facts: [],
    summary: {
      totalFacts: 0,
      eligibleCount: 0,
      suspiciousCount: 0,
      conflictCount: 0,
      externalUnverifiedCount: 0,
      verifiedExternalCount: 0,
      expiredCount: 0,
      supersededCount: 0,
      notAskedCount: 0,
    },
  })))

  const viewedDetail = {
    ...makeDetail(true),
    caseId: 'case-strip-viewed',
    sameVisitReportViews: [{ reportId: 'report-1', version: '1' }],
  }
  const secondCase = {
    ...makeDetail(true),
    caseId: 'case-strip-next',
  }

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const firstMount = render(
    <QueryClientProvider client={client}>
      <OutpatientRecordReferenceStrip
        activeSection="record"
        clinicalReadOnly={false}
        detail={viewedDetail}
        locale="zh-CN"
        onOpenReport={vi.fn()}
        previsit={undefined}
        revision="rev-4"
        scope="scope-strip-4"
      />
    </QueryClientProvider>,
  )

  // 已查看报告不再展示 0 待查看徽标
  const reportTrigger = screen.getByRole('button', { name: /复诊摘要/ })
  expect(reportTrigger.textContent).toContain('1 份')
  expect(reportTrigger.textContent).not.toContain('待查看')

  // 展开复诊摘要后卸载再重挂（模拟同病例跨页签切换），保持展开记忆
  fireEvent.click(reportTrigger)
  expect(screen.getByRole('region', { name: '复诊摘要' })).toBeTruthy()
  firstMount.unmount()

  const secondMount = render(
    <QueryClientProvider client={client}>
      <OutpatientRecordReferenceStrip
        activeSection="record"
        clinicalReadOnly={false}
        detail={viewedDetail}
        locale="zh-CN"
        onOpenReport={vi.fn()}
        previsit={undefined}
        revision="rev-4"
        scope="scope-strip-4"
      />
    </QueryClientProvider>,
  )
  expect(screen.getByRole('button', { name: /复诊摘要/ }).getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('region', { name: '复诊摘要' })).toBeTruthy()

  // 不换 React key 直接切换到另一个 caseId，自动重置为全部收起
  secondMount.rerender(
    <QueryClientProvider client={client}>
      <OutpatientRecordReferenceStrip
        activeSection="record"
        clinicalReadOnly={false}
        detail={secondCase}
        locale="zh-CN"
        onOpenReport={vi.fn()}
        previsit={undefined}
        revision="rev-4"
        scope="scope-strip-4"
      />
    </QueryClientProvider>,
  )
  expect(screen.getByRole('button', { name: /复诊摘要/ }).getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('region', { name: '复诊摘要' })).toBeNull()
})
