// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'
import { afterEach, expect, it, vi } from 'vitest'
import { PrevisitHandoffPanel } from './previsit-handoff-panel.tsx'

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

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const FACT_CHEST = '22222222-2222-4222-8222-222222222222'
const FACT_HTN = '33333333-3333-4333-8333-333333333333'
const FACT_LIPID = '44444444-4444-4444-8444-444444444444'
const FACT_NOCTURNAL = '55555555-5555-4555-8555-555555555555'
const FACT_MOTHER_DIZZY = '66666666-6666-4666-8666-666666666666'

function makeFullHandoff(overrides: Partial<PrevisitHandoff> = {}): PrevisitHandoff {
  const m1 = '最近两个星期快走或爬楼时胸口发闷，休息三四分钟缓解。'
  const m2 = '生气和受凉也会。平时没有高血压，也不抽烟，去年体检血脂具体数值记不清了。'
  const m3 = '我替我爸问，他头晕几天了。'
  const m4 = '说错了，头晕的是我妈，不是我爸。我想知道是不是心脏的问题。'
  const m5 = '现在胸口压得特别厉害，一身冷汗'
  return {
    version: 1,
    method: 'reception',
    reviewed: false,
    handedAt: '2026-12-16T09:31:00+08:00',
    organized: true,
    chiefComplaint: '活动后胸闷两周',
    summary: '自述近 2 周快走或爬楼后胸口发闷，休息可缓解。',
    proxy: '子女',
    questions: ['是否是心脏的问题'],
    priority: { at: '2026-12-16T09:21:00+08:00', quote: m5 },
    messages: [
      { sessionId: SESSION_ID, turn: 1, text: m1, at: '2026-12-16T09:14:00+08:00' },
      { sessionId: SESSION_ID, turn: 2, text: m2, at: '2026-12-16T09:16:00+08:00' },
      { sessionId: SESSION_ID, turn: 3, text: m3, at: '2026-12-16T09:18:00+08:00' },
      { sessionId: SESSION_ID, turn: 4, text: m4, at: '2026-12-16T09:20:00+08:00' },
      { sessionId: SESSION_ID, turn: 5, text: m5, at: '2026-12-16T09:21:00+08:00' },
    ],
    unasked: [FACT_NOCTURNAL],
    visitFacts: {
      version: 2,
      clues: [],
      facts: [
        {
          factId: FACT_CHEST,
          version: 1,
          subject: 'self',
          concept: 'symptom.chest-discomfort',
          status: 'present',
          q: { trigger: 'exertion', additionalTriggers: ['emotion', '受凉'], relief: 'rest', onset: { min: 2, max: 2, unit: 'week', approx: true } },
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '快走或爬楼时胸口发闷，休息三四分钟缓解' },
            { kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '生气和受凉也会' }],
          revisions: [],
        },
        {
          factId: FACT_MOTHER_DIZZY,
          version: 2,
          subject: 'mother',
          concept: 'symptom.dizziness',
          status: 'present',
          q: {},
          time: null,
          sources: [
            { kind: 'patient', sessionId: SESSION_ID, turn: 3, quote: m3 },
            { kind: 'patient', sessionId: SESSION_ID, turn: 4, quote: '说错了，头晕的是我妈，不是我爸' },
          ],
          revisions: [
            {
              previousVersion: 1,
              version: 2,
              source: { kind: 'patient', sessionId: SESSION_ID, turn: 4, quote: '说错了，头晕的是我妈，不是我爸' },
            },
          ],
        },
        {
          factId: FACT_HTN,
          version: 1,
          subject: 'self',
          concept: 'history.hypertension',
          status: 'absent',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '平时没有高血压' }],
          revisions: [],
        },
        {
          factId: FACT_LIPID,
          version: 1,
          subject: 'self',
          concept: 'history.dyslipidemia',
          status: 'unknown',
          q: { source: 'checkup' },
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '去年体检血脂具体数值记不清了' }],
          revisions: [],
        },
        {
          factId: FACT_NOCTURNAL,
          version: 1,
          subject: 'self',
          concept: 'symptom.chest-discomfort.nocturnal',
          status: 'not-asked',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: m1 }],
          revisions: [],
        },
      ],
    },
    ...overrides,
  }
}

it('DR-14 诊前交接区按顺序呈现优先、摘要、四态事实、代述、待核验附件，支持原话与更正回查及收起展开', async () => {
  const client = new QueryClient()
  const handoff = makeFullHandoff()
  const linkedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const source = { kind: 'patient' as const, sessionId: SESSION_ID, turn: 1, quote: handoff.messages[0]!.text }
  handoff.visitFacts.clues.push(
    { clueId: linkedId, title: '已补线索', status: 'not-uploaded', source },
    { clueId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: '待补线索', status: 'not-uploaded', source },
  )
  const documentId = '77777777-7777-4777-8777-777777777777'

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) {
      return Response.json({
        documents: [{
          documentId,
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
    if (url.includes('/visit-facts?version=1')) {
      return Response.json({
        version: 1,
        clues: [],
        facts: [{
          factId: FACT_MOTHER_DIZZY,
          version: 1,
          subject: 'father',
          concept: 'symptom.dizziness',
          status: 'present',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 3, quote: '我替我爸问，他头晕几天了。' }],
          revisions: [],
        }],
      })
    }
    return Response.json({ sessions: [], handoff, liveLinkedClueIds: [linkedId] })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId="case-dr14" patientId="patient-1" session={session} scope="scope-dr14" canWrite zh />
    </QueryClientProvider>,
  )

  const collapsedRegion = await screen.findByRole('region', { name: '诊前交接' })
  const collapsedTrigger = collapsedRegion.querySelector('button')!
  expect(collapsedTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(collapsedTrigger.textContent).toContain('存在 2')
  expect(collapsedTrigger.textContent).toContain('否认 1')
  expect(collapsedTrigger.textContent).toContain('不详 1')
  expect(collapsedTrigger.textContent).toContain('未问及 1')
  expect(collapsedTrigger.textContent).toContain('优先')
  expect(collapsedTrigger.textContent).toContain('患者未核对')
  expect(collapsedTrigger.textContent).toContain('资料待核验')
  expect(screen.queryByText('自述近 2 周快走或爬楼后胸口发闷，休息可缓解。')).toBeNull()

  fireEvent.click(collapsedTrigger)
  const region = await screen.findByRole('region', { name: '诊前交接' })
  expect(region.textContent).toContain('待补线索')
  expect(region.textContent).not.toContain('已补线索')
  expect(region.textContent?.match(/未上传/g)).toHaveLength(1)
  // 接诊时交出 · 患者未核对 + 代述标注
  expect(region.textContent).toContain('接诊时交出')
  expect(region.textContent).toContain('患者未核对')
  expect(region.textContent).toContain('代述 · 子女')

  // 优先行在摘要上方，不含危险信号红条与分诊台回执
  expect(region.textContent).toContain('优先')
  expect(region.textContent).toContain('现在胸口压得特别厉害，一身冷汗')
  expect(region.textContent).not.toContain('危险信号')
  expect(region.textContent).not.toContain('分诊台')

  // 接诊摘要（主诉 + 患者想问）
  expect(region.textContent).toContain('自述近 2 周快走或爬楼后胸口发闷，休息可缓解。')
  expect(region.textContent).toContain('想问医生：')
  expect(region.textContent).toContain('是否是心脏的问题')

  // 顺序校验：优先 -> 摘要 -> 想问医生 -> 存在 -> 否认 -> 不详 -> 未问及 -> 附件
  const text = region.textContent ?? ''
  const order = ['优先', '主诉：活动后胸闷两周', '自述近 2 周', '想问医生：', '存在', '否认', '不详', '未问及', '外院冠脉 CTA 文字报告']
  for (let i = 1; i < order.length; i += 1) {
    expect(text.indexOf(order[i - 1]!)).toBeLessThan(text.indexOf(order[i]!))
  }

  // 四态与代述人标签
  expect(screen.getByText('存在')).toBeTruthy()
  expect(screen.getByText('否认')).toBeTruthy()
  expect(screen.getByText('不详')).toBeTruthy()
  expect(screen.getByText('未问及')).toBeTruthy()
  expect(screen.getByRole('button', { name: /母亲.*头晕/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: /高血压/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: /夜间发作/ })).toBeTruthy()

  // 附件待核验
  expect(region.textContent).toContain('外院冠脉 CTA 文字报告 · 明州市中心医院 · 12-13')
  expect(region.textContent).toContain('待核验')
  expect(screen.getByRole('button', { name: '核验' })).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: /劳力诱发，情绪变化诱发，受凉诱发/ }))
  const triggers = await screen.findByRole('dialog', { name: '预问诊原话' })
  expect(triggers.textContent).toContain('快走或爬楼时胸口发闷')
  expect(triggers.textContent).toContain('生气和受凉也会')
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))

  // 点击带更正记录的事实条目，回查原话与更正
  fireEvent.click(screen.getByRole('button', { name: /母亲.*头晕/ }))
  const dialog = await screen.findByRole('dialog', { name: '预问诊原话' })
  expect(dialog.textContent).toContain('更正记录')
  expect(dialog.textContent).toContain('说错了，头晕的是我妈，不是我爸')
  await waitFor(() => expect(dialog.textContent).toContain('父亲'))
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog', { name: '预问诊原话' })).toBeNull()

  // 收起为单行胶囊并支持再次展开
  fireEvent.click(screen.getByRole('button', { name: '收起' }))
  const expandButton = screen.getByRole('button', { name: /诊前交接/ })
  expect(expandButton.getAttribute('aria-expanded')).toBe('false')
  expect(expandButton.textContent).toContain('存在 2')
  expect(expandButton.textContent).toContain('否认 1')
  expect(expandButton.textContent).toContain('不详 1')
  expect(expandButton.textContent).toContain('未问及 1')
  expect(screen.queryByText('自述近 2 周快走或爬楼后胸口发闷，休息可缓解。')).toBeNull()

  fireEvent.click(expandButton)
  expect(await screen.findByText('自述近 2 周快走或爬楼后胸口发闷，休息可缓解。')).toBeTruthy()
})

it('PF-10 未经智能整理时顶部提示并只列患者原话，不展示四态事实与旧会话摘要', async () => {
  const client = new QueryClient()
  const degradedHandoff: PrevisitHandoff = {
    version: 1,
    method: 'patient',
    reviewed: true,
    handedAt: '2026-12-16T09:24:00+08:00',
    organized: false,
    degraded: true,
    messages: [
      { sessionId: SESSION_ID, turn: 1, text: '最近两个星期爬楼胸口发闷，休息几分钟就好了。', at: '2026-12-16T09:14:00+08:00' },
      { sessionId: SESSION_ID, turn: 2, text: '平时没有高血压，也不抽烟。', at: '2026-12-16T09:18:00+08:00' },
    ],
    questions: [],
    unasked: [],
    visitFacts: { version: 0, clues: [], facts: [] },
  }

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    // 故意携带旧 sessions，证明组件只读 handoff 不再读旧会话摘要
    return Response.json({
      handoff: degradedHandoff,
      sessions: [{
        sessionId: SESSION_ID,
        respondent: 'self',
        rounds: 2,
        flags: ['旧红旗不应出现'],
        summary: '旧会话摘要不应出现',
        unresolved: ['旧待补问不应出现'],
        sources: [],
      }],
    })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId="case-pf10" patientId="patient-1" session={session} scope="scope-pf10" canWrite zh />
    </QueryClientProvider>,
  )

  const collapsedTrigger = await screen.findByRole('button', { name: /诊前交接/ })
  expect(collapsedTrigger.textContent).toContain('未经整理')
  fireEvent.click(collapsedTrigger)
  const region = await screen.findByRole('region', { name: '诊前交接' })
  expect(region.textContent).toContain('本次预问诊未经智能整理，以下为患者原话')
  expect(region.textContent).toContain('最近两个星期爬楼胸口发闷，休息几分钟就好了。')
  expect(region.textContent).toContain('平时没有高血压，也不抽烟。')
  expect(region.textContent).not.toContain('旧会话摘要不应出现')
  expect(region.textContent).not.toContain('旧红旗不应出现')
  expect(screen.queryByText('存在')).toBeNull()
  expect(screen.queryByText('否认')).toBeNull()
  expect(screen.queryByText('未问及')).toBeNull()
})

it('模拟交接展示自述和待核实标记，不表示真人已经核对', async () => {
  const handoff = makeFullHandoff({
    method: 'patient', reviewed: true, priority: undefined, proxy: undefined,
    simulation: [{ turn: 1, source: 'preset', status: 'success' }],
  })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(
    url.endsWith('/external-documents') ? { documents: [] } : { sessions: [], handoff },
  )))
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PrevisitHandoffPanel caseId="case-ai" patientId="patient-1" session={session} scope="scope-ai" canWrite zh />
    </QueryClientProvider>,
  )
  const trigger = await screen.findByRole('button', { name: /诊前交接/ })
  expect(trigger.textContent).toContain('模拟自述')
  fireEvent.click(trigger)
  expect(await screen.findByText('待医生核实')).toBeTruthy()
  expect(screen.queryByText('患者已核对')).toBeNull()
  expect(screen.getByText(handoff.summary!)).toBeTruthy()
})

it('PF-12 接诊时自动交出的交接包在医生端显示“接诊时交出”与“患者未核对”', async () => {
  const client = new QueryClient()
  const handoff = makeFullHandoff({
    method: 'reception',
    reviewed: false,
    priority: undefined,
    proxy: undefined,
  })

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    return Response.json({ sessions: [], handoff })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId="case-pf12" patientId="patient-1" session={session} scope="scope-pf12" canWrite zh />
    </QueryClientProvider>,
  )

  const collapsedTrigger = await screen.findByRole('button', { name: /诊前交接/ })
  expect(collapsedTrigger.textContent).toContain('患者未核对')
  fireEvent.click(collapsedTrigger)
  const region = await screen.findByRole('region', { name: '诊前交接' })
  expect(region.textContent).toContain('接诊时交出')
  expect(region.textContent).toContain('患者未核对')
})

it('PF-14 含优先风险的交接包顶部出现“优先”行含时间与原话，不出现通知分诊台或危险信号红条', async () => {
  const client = new QueryClient()
  const handoff = makeFullHandoff({
    method: 'patient',
    reviewed: true,
    proxy: undefined,
  })

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    return Response.json({ sessions: [], handoff })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId="case-pf14" patientId="patient-1" session={session} scope="scope-pf14" canWrite zh />
    </QueryClientProvider>,
  )

  const collapsedTrigger = await screen.findByRole('button', { name: /诊前交接/ })
  expect(collapsedTrigger.textContent).toContain('优先')
  fireEvent.click(collapsedTrigger)
  const region = await screen.findByRole('region', { name: '诊前交接' })
  expect(region.textContent).toContain('优先')
  expect(region.textContent).toContain('现在胸口压得特别厉害，一身冷汗')
  expect(region.textContent).toContain('已请其告知现场工作人员')
  expect(region.textContent).not.toContain('危险信号')
  expect(region.textContent).not.toContain('分诊台')
  expect(region.textContent).not.toContain('120')
})

it('空白交接包（未进行过预问诊）不渲染交接区', async () => {
  const client = new QueryClient()
  const emptyHandoff: PrevisitHandoff = {
    organized: false,
    version: 1,
    method: 'reception',
    reviewed: false,
    handedAt: '2026-12-16T09:31:00+08:00',
    messages: [],
    questions: [],
    unasked: [],
    visitFacts: { version: 0, clues: [], facts: [] },
  }

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    return Response.json({ sessions: [], handoff: emptyHandoff })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId="case-empty" patientId="patient-1" session={session} scope="scope-empty" canWrite zh />
    </QueryClientProvider>,
  )

  await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled())
  expect(screen.queryByRole('region', { name: '诊前交接' })).toBeNull()
})

it('DR-02 无预问诊时仍显示诊中事实，可按患者回答轮次核对出处', async () => {
  const client = new QueryClient()
  const caseId = 'aaaa1111-1111-4111-8111-111111111111'
  const quote = '走快了胸口像压了块石头。'
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    if (url.endsWith('/visit-facts')) return Response.json({
      version: 1, clues: [], facts: [{
        factId: FACT_MOTHER_DIZZY, version: 1, concept: 'symptom.chest-discomfort', subject: 'self',
        status: 'present', time: null, q: {}, revisions: [],
        sources: [{ kind: 'patient', sessionId: caseId, turn: 4, quote }],
      }],
    })
    return Response.json({ sessions: [] })
  }))
  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId={caseId} patientId="patient-1" session={session} scope="scope-dr02" canWrite zh
        consultationTurns={[{ speaker: 'patient', source: 'patient-in-person', kind: 'text', sequence: 4, messageText: quote }]} />
    </QueryClientProvider>,
  )
  const trigger = await screen.findByRole('button', { name: /诊中事实/ })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(trigger.textContent).toContain('存在 1')
  fireEvent.click(trigger)
  const chip = await screen.findByRole('button', { name: /诊中/ })
  fireEvent.click(chip)
  const dialog = await screen.findByRole('dialog', { name: /诊中原话/ })
  expect(dialog.textContent).toContain('第 4 轮')
  expect(dialog.textContent).toContain(quote)
  expect(screen.queryByText('患者未核对')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  fireEvent.click(screen.getByRole('button', { name: '收起' }))
  expect(screen.getByRole('button', { name: /诊中事实/ }).getAttribute('aria-expanded')).toBe('false')
})

it('A03 疑似风险线索仅医生端展示原话、时间与回查高亮，不包含危险信号或分诊台字样', async () => {
  const client = new QueryClient()
  const riskQuote = '刚才突然眼前发黑几秒钟'
  const handoff = makeFullHandoff({
    priority: undefined,
    proxy: undefined,
    reviewed: true,
    method: 'patient',
    unasked: [],
    messages: [
      { sessionId: SESSION_ID, turn: 1, text: '这几天活动后胸口发闷，' + riskQuote, at: '2026-12-16T09:14:00+08:00' },
    ],
    suspectedRisks: [
      {
        sessionId: SESSION_ID,
        turn: 1,
        quote: riskQuote,
        at: '2026-12-16T09:14:00+08:00',
        label: '疑似短暂黑矇风险线索',
      },
    ],
    visitFacts: {
      version: 1,
      clues: [],
      facts: [{
        factId: FACT_LIPID,
        version: 1,
        subject: 'self',
        concept: 'allergy.drug',
        conceptName: '药物过敏',
        status: 'unknown',
        unknownReason: 'declined',
        q: {},
        time: null,
        sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: riskQuote }],
        revisions: [],
      }],
    },
  })

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) return Response.json({ documents: [] })
    return Response.json({ sessions: [], handoff })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId="case-a03" patientId="patient-1" session={session} scope="scope-a03" canWrite zh />
    </QueryClientProvider>,
  )

  const collapsedTrigger = await screen.findByRole('button', { name: /诊前交接/ })
  expect(collapsedTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(collapsedTrigger.textContent).toContain('疑似风险 1')
  fireEvent.click(collapsedTrigger)

  const region = await screen.findByRole('region', { name: '诊前交接' })
  const riskSection = region.querySelector('[data-handoff-section="suspected-risks"]')
  expect(riskSection).toBeTruthy()
  expect(riskSection?.textContent).toContain('疑似风险线索')
  expect(riskSection?.textContent).toContain('疑似短暂黑矇风险线索')
  expect(riskSection?.textContent).toContain(riskQuote)
  expect(riskSection?.textContent).toContain('仅医生端展示')
  expect(region.textContent).not.toContain('危险信号')
  expect(region.textContent).not.toContain('分诊台')
  expect(region.textContent).toContain('暂不回答')

  fireEvent.click(screen.getByRole('button', { name: '查看原话' }))
  const dialog = await screen.findByRole('dialog', { name: '预问诊原话' })
  expect(dialog.querySelector('mark')?.textContent).toBe(riskQuote)
  expect(dialog.textContent).toContain('疑似短暂黑矇风险线索')
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
})

it('A07 并发接诊未整理原话、交接后补充与 #1090 资料识别摘要分区分层展示', async () => {
  const client = new QueryClient()
  const docReportId = '88888888-8888-4888-8888-888888888888'
  const docDupId = '99999999-9999-4999-8999-999999999999'
  const docMedId = '77777777-7777-4777-8777-777777777779'
  const handoff = makeFullHandoff({
    organized: false,
    priority: undefined,
    proxy: undefined,
    unasked: [],
    messages: [{ sessionId: SESSION_ID, turn: 1, text: '左耳耳鸣三天。', at: '2026-12-16T09:10:00+08:00' }],
    unorganizedMessages: [{
      utteranceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      sessionId: SESSION_ID,
      turn: 2,
      text: '刚想起来晚上耳鸣更明显',
      at: '2026-12-16T09:15:00+08:00',
    }],
    chiefComplaint: '左耳耳鸣三天',
    summary: '自述左耳耳鸣三天。',
    visitFacts: {
      version: 1,
      clues: [],
      facts: [{
        factId: FACT_CHEST,
        version: 1,
        subject: 'self',
        concept: 'symptom.tinnitus',
        conceptName: '耳鸣',
        status: 'present',
        q: { location: '左耳' },
        time: '三天',
        sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '左耳耳鸣三天。' }],
        revisions: [],
      }],
    },
  })
  const supplements = [
    {
      supplementId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      sessionId: SESSION_ID,
      author: 'family' as const,
      source: 'patient-text' as const,
      text: '家属补充：昨晚几乎没睡好',
      at: '2026-12-16T09:35:00+08:00',
    },
    {
      supplementId: 'cccccccc-dddd-4eee-8fff-000000000000',
      sessionId: SESSION_ID,
      author: 'patient' as const,
      source: 'patient-voice' as const,
      text: '语音补充：今天早晨头略沉',
      at: '2026-12-16T09:36:00+08:00',
    },
  ]

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/external-documents')) {
      return Response.json({
        documents: [
          {
            documentId: docReportId,
            patientId: 'patient-1',
            version: 1,
            title: '血脂检验单',
            institution: '明州市中心医院',
            date: '2026-12-14',
            source: 'patient-upload',
            mediaType: 'image/jpeg',
            uploadedAt: '2026-12-16T09:12:00.000Z',
            size: 1024,
            supplements: null,
            available: true,
            accepted: [],
            recognition: {
              name: '血脂检验单',
              source: '明州市中心医院',
              date: '2026-12-14',
              category: 'report',
              reportKind: 'lab',
              summary: 'LDL-C 偏高，余项未见明显异常',
              reportItems: [{ name: 'LDL-C', value: '4.1', unit: 'mmol/L', flag: '↑', status: 'high' }],
            },
          },
          {
            documentId: docDupId,
            patientId: 'patient-1',
            version: 1,
            title: '血脂检验单（重复拍摄）',
            source: 'patient-upload',
            mediaType: 'image/jpeg',
            uploadedAt: '2026-12-16T09:13:00.000Z',
            size: 1024,
            supplements: null,
            available: true,
            accepted: [],
            duplicateOf: docReportId,
          },
          {
            documentId: docMedId,
            patientId: 'patient-1',
            version: 1,
            title: '阿托伐他汀钙片药盒',
            source: 'patient-upload',
            mediaType: 'image/jpeg',
            uploadedAt: '2026-12-16T09:14:00.000Z',
            size: 512,
            supplements: null,
            available: true,
            accepted: [],
            recognition: {
              name: '阿托伐他汀钙片药盒',
              source: '患者拍摄',
              date: '2026-12-14',
              category: 'medication-box',
              medications: [{ name: '阿托伐他汀钙片', specification: '20mg*7片' }],
            },
          },
        ],
      })
    }
    return Response.json({ sessions: [], handoff, supplements })
  }))

  render(
    <QueryClientProvider client={client}>
      <PrevisitHandoffPanel caseId="case-a07" patientId="patient-1" session={session} scope="scope-a07" canWrite zh />
    </QueryClientProvider>,
  )

  const collapsedTrigger = await screen.findByRole('button', { name: /诊前交接/ })
  expect(collapsedTrigger.getAttribute('aria-expanded')).toBe('false')
  expect(collapsedTrigger.textContent).toContain('未整理 1')
  expect(collapsedTrigger.textContent).toContain('追加补充 2')
  fireEvent.click(collapsedTrigger)

  const region = await screen.findByRole('region', { name: '诊前交接' })
  // 已有结构化事实 + 未整理原话共存，不降级丢失第 1 轮事实
  expect(region.getAttribute('data-handoff-mode')).toBe('structured')
  expect(region.textContent).toContain('左耳耳鸣三天')
  expect(region.querySelector('[data-handoff-section="unorganized-messages"]')?.textContent).toContain('刚想起来晚上耳鸣更明显')

  const suppSection = region.querySelector('[data-handoff-section="post-handoff-supplements"]')
  expect(suppSection?.textContent).toContain('家属补充')
  expect(suppSection?.textContent).toContain('文字输入')
  expect(suppSection?.textContent).toContain('昨晚几乎没睡好')
  expect(suppSection?.textContent).toContain('患者本人')
  expect(suppSection?.textContent).toContain('语音转写')
  expect(suppSection?.textContent).toContain('今天早晨头略沉')

  // #1090 资料识别摘要、异常项、重复提示、药盒未核实提示
  expect(region.textContent).toContain('检验报告')
  expect(region.textContent).toContain('LDL-C 偏高')
  expect(region.textContent).toContain('4.1 mmol/L')
  expect(region.textContent).toContain('疑似重复')
  expect(region.textContent).toContain('药盒')
  expect(region.textContent).toContain('阿托伐他汀钙片 20mg*7片')
})
