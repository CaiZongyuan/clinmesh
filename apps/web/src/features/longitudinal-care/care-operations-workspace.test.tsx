// @vitest-environment jsdom
import type { CareOutreachAttempt, CareWorkItem } from '@clinmesh/contracts/care-work-item'
import type { SessionContext } from '@clinmesh/contracts/his'
import { CONTRACT_MODULE_IDS } from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { CareOperationsWorkspace } from './care-operations-workspace.tsx'

const clients: QueryClient[] = []

function makeQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  clients.push(client)
  return client
}

function makeSession(roleCode: 'followup-nurse' | 'outpatient-doctor'): SessionContext {
  return {
    actor: {
      actorId: `actor-${roleCode}`,
      epoch: 'epoch-1',
      locationId: `location-${roleCode}`,
      organizationId: 'organization-clinmesh',
      practitionerId: `practitioner-${roleCode}`,
      practitionerRoleId: `practitioner-role-${roleCode}`,
      roleCode,
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [
      {
        code: roleCode,
        id: `practitioner-role-${roleCode}`,
        locationId: `location-${roleCode}`,
        organizationId: 'organization-clinmesh',
        practitionerId: `practitioner-${roleCode}`,
        practitionerName: roleCode === 'followup-nurse' ? '合成随访护士' : '合成门诊医生',
      },
    ],
    enabledModules: [...CONTRACT_MODULE_IDS],
    user: {
      email: roleCode === 'followup-nurse' ? 'followup@demo.clinmesh.local' : 'doctor@demo.clinmesh.local',
      id: `user-${roleCode}`,
      name: roleCode === 'followup-nurse' ? '合成随访护士' : '合成门诊医生',
    },
    worldMode: 'sandbox',
  }
}

function makeWorkItem(overrides: Partial<CareWorkItem> = {}): CareWorkItem {
  return {
    workItemId: 'wi-001',
    patientId: 'pat-internal-uuid-001',
    patientName: '合成林素梅',
    organizationId: 'organization-clinmesh',
    carePlanId: 'plan-internal-uuid-001',
    carePlanVersion: 1,
    mergedPlanIds: [],
    closureId: null,
    timepointId: 't-plus-7',
    targetDecisionKey: null,
    stableKey: 'care-plan:plan-1:v1:t-plus-7',
    kind: 'symptom-check',
    tier: 'routine',
    status: 'pending-contact',
    qaAuditStatus: null,
    assignedRoleId: 'practitioner-role-outpatient-doctor',
    claimedByRoleId: null,
    claimedAt: null,
    dueAt: '2026-06-08T02:00:00.000Z',
    deliveredAt: null,
    deliveryChannel: null,
    deliveryBasis: null,
    deliveryRecordedByRoleId: null,
    replyDeadlineAt: null,
    repliedAt: null,
    escalationDeadlineAt: null,
    escalatedAt: null,
    escalatedToRoleId: null,
    escalationReason: null,
    followupCard: {
      protocolId: 'coronary-cad-followup',
      protocolVersion: '1.0.0',
      protocolTitleZh: '冠心病出院与门诊二级预防随访方案',
      timepointId: 't-plus-7',
      timepointLabelZh: '计划生效后第 7 天',
      offsetDays: 7,
      windowBeforeDays: 1,
      windowAfterDays: 3,
      mandatoryInPerson: false,
      goals: ['LDL-C < 1.8 mmol/L', '规律服药无出血事件'],
      generationMode: 'deterministic-structured-card',
      collectionItems: [
        {
          id: 'chest-pain',
          kind: 'symptom-question',
          conceptCode: '29857009',
          labelZh: '近期是否有胸痛或胸闷加重',
          required: true,
        },
      ],
      educationNodes: [],
    },
    contactRecords: [],
    replyPayload: null,
    triageResult: null,
    resolutionKind: null,
    resolutionNote: null,
    resolvedByRoleId: null,
    resolvedAt: null,
    revision: 1,
    createdAt: '2026-06-08T02:00:00.000Z',
    updatedAt: '2026-06-08T02:00:00.000Z',
    ...overrides,
  }
}

function makeCommandReceipt(auditId: string, workItem: CareWorkItem) {
  return {
    auditId,
    data: { workItem },
    effects: [{ kind: 'updated', reference: `CareWorkItem/${workItem.workItemId}`, versionId: String(workItem.revision) }],
    requestId: `req-${auditId}`,
    warnings: [],
  }
}

describe('CareOperationsWorkspace', () => {
  afterEach(async () => {
    cleanup()
    vi.restoreAllMocks()
    while (clients.length > 0) {
      clients.pop()?.clear()
    }
    await act(async () => {
      await Promise.resolve()
    })
  })

  it('groups queue into four tiers, strips synthetic labels & internal IDs, omits zero counts, and executes claim -> record-contact -> escalate -> resolve updating daily resolved count', async () => {
    let items: CareWorkItem[] = [
      makeWorkItem({
        workItemId: 'wi-urgent',
        patientId: 'pat-uuid-urgent',
        patientName: '合成陈建国',
        tier: 'urgent-red-flag',
        status: 'pending-escalation',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-10T01:00:00.000Z',
        deliveredAt: '2026-06-09T02:00:00.000Z',
        repliedAt: '2026-06-10T00:30:00.000Z',
        replyPayload: {
          replyId: 'reply-1',
          repliedAt: '2026-06-10T00:30:00.000Z',
          sourceReference: 'PatientReply/reply-1',
          sourceVersion: '1',
          items: [
            {
              collectionItemId: 'chest-pain',
              conceptCode: '29857009',
              presence: 'present',
              rawAnswerText: '昨晚胸闷持续 20 分钟伴出汗',
            },
          ],
        },
        triageResult: {
          severity: 'urgent-red-flag',
          matchedRuleIds: ['rule-chest-pain'],
          rationalesZh: ['持续性胸闷伴大汗'],
          medicalGuidanceZh: '检测到紧急警示症状，请立即前往急诊科就诊或拨打 120。',
          urgentBypassQuietHours: true,
          evaluatedAt: '2026-06-10T00:30:00.000Z',
        },
      }),
      makeWorkItem({
        workItemId: 'wi-pending',
        patientId: 'pat-uuid-pending',
        patientName: '合成林素梅',
        tier: 'routine',
        status: 'pending-contact',
      }),
    ]

    const calls: Array<{ url: string; method: string; body?: unknown; idempotencyKey?: string | null }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      if (url.includes('/api/his/v1/workspace/events')) {
        return new Response(null, { status: 404 })
      }
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/outreach-attempts') && method === 'GET') {
        const workItemId = url.split('/').at(-2) ?? ''
        return new Response(JSON.stringify({ workItemId, attempts: [] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/longitudinal/work-items') && method === 'GET') {
        return new Response(JSON.stringify({ workItems: items }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) as { input: Record<string, unknown> } : undefined
      calls.push({ url, method, body: parsedBody, idempotencyKey: headers.get('idempotency-key') })

      if (url.endsWith('/wi-pending/claim')) {
        const updated = {
          ...items[1]!,
          claimedByRoleId: 'practitioner-role-followup-nurse',
          claimedAt: '2026-06-10T02:05:00.000Z',
          revision: 2,
          updatedAt: '2026-06-10T02:05:00.000Z',
        }
        items = [items[0]!, updated]
        return new Response(JSON.stringify(makeCommandReceipt('audit-claim', updated)), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/wi-pending/record-contact')) {
        const updated: CareWorkItem = {
          ...items[1]!,
          status: 'awaiting-patient',
          deliveredAt: '2026-06-10T02:10:00.000Z',
          deliveryChannel: 'manual-phone',
          deliveryBasis: '已电话核实并告知随访说明',
          deliveryRecordedByRoleId: 'practitioner-role-followup-nurse',
          replyDeadlineAt: '2026-06-13T02:10:00.000Z',
          contactRecords: [
            {
              contactId: 'contact-1',
              recordedAt: '2026-06-10T02:10:00.000Z',
              recordedByRoleId: 'practitioner-role-followup-nurse',
              recordedByActorId: 'actor-followup-nurse',
              connected: true,
              notified: true,
              entryDelivered: true,
              deliveryChannel: 'manual-phone',
              deliveryBasis: '已电话核实并告知随访说明',
              outcome: 'entry-delivered',
            },
          ],
          revision: 3,
          updatedAt: '2026-06-10T02:10:00.000Z',
        }
        items = [items[0]!, updated]
        return new Response(JSON.stringify(makeCommandReceipt('audit-contact', updated)), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/wi-pending/escalate')) {
        const updated: CareWorkItem = {
          ...items[1]!,
          tier: 'same-day-manual',
          status: 'pending-escalation',
          escalatedAt: '2026-06-10T02:15:00.000Z',
          escalatedToRoleId: 'practitioner-role-outpatient-doctor',
          escalationReason: '血压波动需责任医生评估',
          revision: 4,
          updatedAt: '2026-06-10T02:15:00.000Z',
        }
        items = [items[0]!, updated]
        return new Response(JSON.stringify(makeCommandReceipt('audit-escalate', updated)), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/wi-pending/resolve')) {
        const updated: CareWorkItem = {
          ...items[1]!,
          status: 'resolved',
          resolutionKind: 'manual-resolved',
          resolutionNote: '已完成人工处置并交代复诊计划',
          resolvedByRoleId: 'practitioner-role-followup-nurse',
          resolvedAt: '2026-06-10T02:20:00.000Z',
          revision: 5,
          updatedAt: '2026-06-10T02:20:00.000Z',
        }
        items = [items[0]!, updated]
        return new Response(JSON.stringify(makeCommandReceipt('audit-resolve', updated)), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const user = userEvent.setup()
    const { container } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace locale="zh-CN" session={makeSession('followup-nurse')} />
      </QueryClientProvider>,
    )

    // 左栏队列分档 & 界面减法核验（无“合成”、无内部编号、无“建设中”、零计数不显示）
    const queue = await screen.findByRole('region', { name: '随访队列' })
    expect(await within(queue).findByText('紧急红旗')).toBeTruthy()
    expect(within(queue).getByText('待联系（未交付入口）')).toBeTruthy()
    expect(within(queue).getByText('常规待处置')).toBeTruthy()
    expect(within(queue).getByText('已排期')).toBeTruthy()
    expect(within(queue).getByText('陈建国')).toBeTruthy()
    expect(within(queue).getByText('林素梅')).toBeTruthy()
    expect(container.textContent).not.toMatch(/合成|建设中|pat-uuid-|wi-urgent|wi-pending|plan-internal-uuid/)
    // 常规待处置与已排期为 0 项，不显示 0 计数徽章
    expect(within(queue).queryByText(/^0$/)).toBeNull()
    // 患者随访入口签发槽位存在且渲染“签发患者随访入口”控件（标 data-agent-confirm）
    const entrySlot = container.querySelector('[data-slot="care-operations-patient-entry"]')
    expect(entrySlot).not.toBeNull()
    expect(within(entrySlot as HTMLElement).getByRole('button', { name: /签发患者随访入口|换领患者随访入口/ }).hasAttribute('data-agent-confirm')).toBe(true)

    // 默认选中紧急红旗项，右栏展示真实患者原始回复与紧急提示
    expect(await screen.findByText('昨晚胸闷持续 20 分钟伴出汗')).toBeTruthy()
    expect(screen.getByText(/检测到紧急警示症状/)).toBeTruthy()

    // 切换到待联系工作项（林素梅）
    await user.click(within(queue).getByRole('button', { name: /林素梅/ }))
    expect(await screen.findByText('LDL-C < 1.8 mmol/L')).toBeTruthy()

    // 1. 认领工作项（标 data-agent-confirm）
    const claimBtn = await screen.findByRole('button', { name: '认领工作项' })
    expect(claimBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(claimBtn)
    await waitFor(() => {
      expect(calls.some(c => c.url.endsWith('/wi-pending/claim') && Boolean(c.idempotencyKey))).toBe(true)
    })

    // 2. 登记人工联系与入口交付
    await user.click(await screen.findByRole('combobox', { name: '联系结果' }))
    await user.click(await screen.findByRole('option', { name: '已交付随访入口' }))
    await user.type(await screen.findByLabelText('交付依据'), '已电话核实并告知随访说明')
    const recordBtn = screen.getByRole('button', { name: '登记联系记录' })
    expect(recordBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(recordBtn)
    await waitFor(() => {
      expect(calls.some(c => c.url.endsWith('/wi-pending/record-contact'))).toBe(true)
    })
    expect((await screen.findAllByText('已电话核实并告知随访说明')).length).toBeGreaterThanOrEqual(1)

    // 3. 升级给责任医生
    await user.type(screen.getByLabelText('升级原因'), '血压波动需责任医生评估')
    const escalateBtn = screen.getByRole('button', { name: '升级给责任医生' })
    expect(escalateBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(escalateBtn)
    await waitFor(() => {
      expect(calls.some(c => c.url.endsWith('/wi-pending/escalate'))).toBe(true)
    })

    // 4. 处置结案并校验当日已处理量更新为 1
    await user.type(screen.getByLabelText('结案说明'), '已完成人工处置并交代复诊计划')
    const resolveBtn = screen.getByRole('button', { name: '处置结案' })
    expect(resolveBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(resolveBtn)
    await waitFor(() => {
      expect(calls.some(c => c.url.endsWith('/wi-pending/resolve'))).toBe(true)
    })
    const dailyMetric = await screen.findByRole('status', { name: '当日已处理量' })
    expect(within(dailyMetric).getByText('1')).toBeTruthy()
  })

  it('renders read-only view with Return to Consultation action for outpatient-doctor without any disposition controls', async () => {
    const onReturn = vi.fn()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/his/v1/workspace/events')) return new Response(null, { status: 404 })
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/outreach-attempts')) {
        const workItemId = url.split('/').at(-2) ?? ''
        return new Response(JSON.stringify({ workItemId, attempts: [] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      return new Response(JSON.stringify({ workItems: [makeWorkItem()] }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    })

    const user = userEvent.setup()
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace
          locale="zh-CN"
          onReturnToConsultation={onReturn}
          session={makeSession('outpatient-doctor')}
        />
      </QueryClientProvider>,
    )

    expect(await screen.findByText('只读查看')).toBeTruthy()
    const detail = screen.getByRole('region', { name: '工作项详情与处置' })
    expect(await within(detail).findByText('林素梅')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '认领工作项' })).toBeNull()
    expect(screen.queryByRole('button', { name: /签发患者随访入口|换领患者随访入口/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '登记联系记录' })).toBeNull()
    expect(screen.queryByRole('button', { name: '升级给责任医生' })).toBeNull()
    expect(screen.queryByRole('button', { name: '处置结案' })).toBeNull()

    await user.click(screen.getByRole('button', { name: '返回接诊台' }))
    expect(onReturn).toHaveBeenCalledTimes(1)
  })

  it('shows in-person guard, supports 409 conflict safe refresh, and refreshes queue on longitudinal SSE invalidation events', async () => {
    let listReads = 0
    let eventController: ReadableStreamDefaultController<Uint8Array> | undefined
    let currentItems: CareWorkItem[] = [
      makeWorkItem({
        workItemId: 'wi-in-person',
        patientName: '合成周大明',
        kind: 'in-person-followup',
        status: 'pending-contact',
        followupCard: {
          ...makeWorkItem().followupCard,
          mandatoryInPerson: true,
        },
      }),
    ]

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.includes('/api/his/v1/workspace/events')) {
        return new Response(new ReadableStream({
          start(controller) {
            eventController = controller
            controller.enqueue(new TextEncoder().encode('{"type":"ready","cursor":"1.tok"}\n'))
          },
        }))
      }
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/outreach-attempts') && method === 'GET') {
        const workItemId = url.split('/').at(-2) ?? ''
        return new Response(JSON.stringify({ workItemId, attempts: [] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/longitudinal/work-items') && method === 'GET') {
        listReads += 1
        return new Response(JSON.stringify({ workItems: currentItems }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/wi-in-person/claim')) {
        return new Response(JSON.stringify({
          error: { code: 'WORKFLOW_CONFLICT', message: '工作项版本已变化，请刷新后重试' },
        }), { headers: { 'content-type': 'application/json' }, status: 409 })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const user = userEvent.setup()
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace locale="zh-CN" session={makeSession('followup-nurse')} />
      </QueryClientProvider>,
    )

    expect(await screen.findByText('面对面随访禁自动完成')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: '认领工作项' }))
    const refreshBtn = await screen.findByRole('button', { name: '刷新工作项' })
    const readsBeforeRefresh = listReads
    await user.click(refreshBtn)
    await waitFor(() => {
      expect(listReads).toBeGreaterThan(readsBeforeRefresh)
    })

    // 收到 longitudinal 失效事件后自动安全刷新队列
    const readsBeforeEvent = listReads
    currentItems = [
      { ...currentItems[0]!, patientName: '合成周大明复诊' },
    ]
    eventController?.enqueue(new TextEncoder().encode(
      `${JSON.stringify({ type: 'invalidate', cursor: '2.tok', event: { family: 'longitudinal', subjectId: 'wi-in-person', revision: 2 } })}\n`,
    ))
    await waitFor(() => {
      expect(listReads).toBeGreaterThan(readsBeforeEvent)
    })
    eventController?.close()
  })

  it('resets all disposition form fields and clears mutation errors when switching selected work items', async () => {
    const items: CareWorkItem[] = [
      makeWorkItem({
        workItemId: 'wi-patient-a',
        patientId: 'pat-a',
        patientName: '合成张建华',
        tier: 'routine',
        status: 'pending-contact',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-10T01:00:00.000Z',
      }),
      makeWorkItem({
        workItemId: 'wi-patient-b',
        patientId: 'pat-b',
        patientName: '合成李秀英',
        tier: 'routine',
        status: 'pending-contact',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-10T01:05:00.000Z',
      }),
    ]

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.includes('/api/his/v1/workspace/events')) return new Response(null, { status: 404 })
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/outreach-attempts') && method === 'GET') {
        const workItemId = url.split('/').at(-2) ?? ''
        return new Response(JSON.stringify({ workItemId, attempts: [] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/longitudinal/work-items') && method === 'GET') {
        return new Response(JSON.stringify({ workItems: items }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/wi-patient-a/escalate')) {
        return new Response(JSON.stringify({
          error: { code: 'WORKFLOW_CONFLICT', message: 'RAW_SERVER_CONFLICT_MESSAGE_A' },
        }), { headers: { 'content-type': 'application/json' }, status: 409 })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const user = userEvent.setup()
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace locale="zh-CN" session={makeSession('followup-nurse')} />
      </QueryClientProvider>,
    )

    const queue = await screen.findByRole('region', { name: '随访队列' })
    expect(await within(queue).findByText('张建华')).toBeTruthy()
    expect(within(queue).getByText('李秀英')).toBeTruthy()

    // 在患者 A 上填写全部处置表单字段（联系结果、交付渠道与依据、电话摘要、升级原因、结案类型与说明）
    await user.click(await screen.findByRole('combobox', { name: '联系结果' }))
    await user.click(await screen.findByRole('option', { name: '电话核实' }))
    await user.click(screen.getByRole('checkbox', { name: '同步标记随访入口已交付' }))
    await user.click(screen.getByRole('combobox', { name: '交付渠道' }))
    await user.click(await screen.findByRole('option', { name: '面对面交付' }))
    await user.type(screen.getByLabelText('交付依据'), '患者A面对面交付依据')
    await user.type(screen.getByLabelText('电话核实摘要'), '患者A电话核实摘要')
    await user.type(screen.getByLabelText('升级原因'), '患者A胸痛升级原因')
    await user.click(screen.getByRole('combobox', { name: '结案类型' }))
    await user.click(await screen.findByRole('option', { name: '已转介处理' }))
    await user.type(screen.getByLabelText('结案说明'), '患者A结案说明')

    // 触发一次失败的升级请求，使错误提示出现
    await user.click(screen.getByRole('button', { name: '升级给责任医生' }))
    expect(await screen.findByText('处置未完成')).toBeTruthy()

    // 切换至患者 B：全部表单状态与 4 个 mutation 错误必须重置
    await user.click(within(queue).getByRole('button', { name: /李秀英/ }))
    const detail = screen.getByRole('region', { name: '工作项详情与处置' })
    expect(await within(detail).findByText('李秀英')).toBeTruthy()

    expect(screen.queryByText('处置未完成')).toBeNull()
    expect(screen.getByRole('combobox', { name: '联系结果' }).textContent).toContain('未接通')
    expect(screen.queryByLabelText('交付依据')).toBeNull()
    expect(screen.queryByLabelText('电话核实摘要')).toBeNull()
    expect((screen.getByLabelText('升级原因') as HTMLInputElement).value).toBe('')
    expect(screen.getByRole('combobox', { name: '结案类型' }).textContent).toContain('人工处置结案')
    expect((screen.getByLabelText('结案说明') as HTMLTextAreaElement).value).toBe('')

    // 重新切到“电话核实”并勾选同步交付，确认隐藏字段（交付渠道、交付依据、电话摘要、勾选状态）也已重置
    await user.click(screen.getByRole('combobox', { name: '联系结果' }))
    await user.click(await screen.findByRole('option', { name: '电话核实' }))
    const deliveredCheckbox = screen.getByRole('checkbox', { name: '同步标记随访入口已交付' })
    expect(deliveredCheckbox.getAttribute('aria-checked')).toBe('false')
    expect((screen.getByLabelText('电话核实摘要') as HTMLTextAreaElement).value).toBe('')
    await user.click(deliveredCheckbox)
    expect(screen.getByRole('combobox', { name: '交付渠道' }).textContent).toContain('电话联系')
    expect((screen.getByLabelText('交付依据') as HTMLInputElement).value).toBe('')
  })

  it('renders localized error feedback via getWorkspaceErrorMessage instead of raw server or network messages and clears errors on refresh', async () => {
    const items: CareWorkItem[] = [
      makeWorkItem({
        workItemId: 'wi-err',
        patientName: '合成赵敏',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-10T01:00:00.000Z',
      }),
    ]

    let escalateAttempt = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.includes('/api/his/v1/workspace/events')) return new Response(null, { status: 404 })
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/outreach-attempts') && method === 'GET') {
        const workItemId = url.split('/').at(-2) ?? ''
        return new Response(JSON.stringify({ workItemId, attempts: [] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/longitudinal/work-items') && method === 'GET') {
        return new Response(JSON.stringify({ workItems: items }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/wi-err/escalate')) {
        escalateAttempt += 1
        if (escalateAttempt === 1) {
          return new Response(JSON.stringify({
            error: { code: 'WORKFLOW_CONFLICT', message: 'RAW_UNCONTROLLED_CONFLICT_TOKEN' },
          }), { headers: { 'content-type': 'application/json' }, status: 409 })
        }
        throw new TypeError('RAW_LOW_LEVEL_FETCH_FAILURE')
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const user = userEvent.setup()
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace locale="zh-CN" session={makeSession('followup-nurse')} />
      </QueryClientProvider>,
    )

    await user.type(await screen.findByLabelText('升级原因'), '需要责任医生复核')
    await user.click(screen.getByRole('button', { name: '升级给责任医生' }))

    const zhMessages = getWorkspaceMessages('zh-CN')
    expect(await screen.findByText('处置未完成')).toBeTruthy()
    expect(screen.queryByText(/RAW_UNCONTROLLED_CONFLICT_TOKEN/)).toBeNull()
    expect(screen.getByText(zhMessages.operationConflictDescription)).toBeTruthy()

    // 点击刷新工作项后，旧冲突错误被清除
    await user.click(screen.getByRole('button', { name: '刷新工作项' }))
    await waitFor(() => {
      expect(screen.queryByText('处置未完成')).toBeNull()
    })

    // 底层网络错误也不得透出原始英文异常文本
    await user.click(screen.getByRole('button', { name: '升级给责任医生' }))
    expect(await screen.findByText('处置未完成')).toBeTruthy()
    expect(screen.queryByText(/RAW_LOW_LEVEL_FETCH_FAILURE/)).toBeNull()
    expect(screen.getByText(zhMessages.networkErrorDescription)).toBeTruthy()
  })

  it('issues and reissues single-use followup patient entry in memory only (with QR, data-agent-confirm, and revocation notice) without writing to storage or URL', async () => {
    const items: CareWorkItem[] = [
      makeWorkItem({
        workItemId: 'wi-entry-1',
        patientId: 'pat-entry-1',
        patientName: '合成周建国',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-10T01:00:00.000Z',
      }),
      makeWorkItem({
        workItemId: 'wi-entry-2',
        patientId: 'pat-entry-2',
        patientName: '合成吴芳',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-10T01:05:00.000Z',
      }),
    ]
    const token1 = 'A'.repeat(43)
    const token2 = 'B'.repeat(43)
    const issueCalls: Array<{ body: unknown; idempotencyKey: string | null }> = []

    localStorage.clear()
    sessionStorage.clear()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      if (url.includes('/api/his/v1/workspace/events')) return new Response(null, { status: 404 })
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/outreach-attempts') && method === 'GET') {
        const workItemId = url.split('/').at(-2) ?? ''
        return new Response(JSON.stringify({ workItemId, attempts: [] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/longitudinal/work-items') && method === 'GET') {
        return new Response(JSON.stringify({ workItems: items }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/identity/patient-channel/entries') && method === 'POST') {
        const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined
        issueCalls.push({ body: parsedBody, idempotencyKey: headers.get('idempotency-key') })
        const isFirst = issueCalls.length === 1
        const token = isFirst ? token1 : token2
        return new Response(JSON.stringify({
          auditId: isFirst ? 'audit-entry-1' : 'audit-entry-2',
          data: {
            sessionId: isFirst ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222',
            expiresAt: '2026-06-17T02:00:00.000Z',
          },
          effects: [{ kind: 'created', reference: 'PatientChannelSession/1', versionId: '1' }],
          requestId: isFirst ? 'req-entry-1' : 'req-entry-2',
          warnings: [],
          entryToken: token,
          entryPath: `/p/followup#${token}`,
        }), { headers: { 'content-type': 'application/json' }, status: 200 })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const user = userEvent.setup()
    const { container } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace locale="zh-CN" session={makeSession('followup-nurse')} />
      </QueryClientProvider>,
    )

    await within(screen.getByRole('region', { name: '工作项详情与处置' })).findByText('周建国')
    const entrySlot = container.querySelector('[data-slot="care-operations-patient-entry"]') as HTMLElement
    expect(entrySlot).not.toBeNull()
    const issueBtn = await within(entrySlot).findByRole('button', { name: '签发患者随访入口' })
    expect(issueBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect(entrySlot.textContent).toContain('换领后旧随访入口')

    // 首次签发
    await user.click(issueBtn)
    const linkInput1 = await within(entrySlot).findByLabelText('一次性随访链接') as HTMLInputElement
    expect(linkInput1.value).toBe(`${window.location.origin}/p/followup#${token1}`)
    expect(linkInput1.hasAttribute('data-agent-secret')).toBe(true)
    const qrSvg = within(entrySlot).getByRole('img', { name: '患者随访入口二维码' })
    expect(qrSvg.hasAttribute('data-agent-secret')).toBe(true)
    expect(issueCalls).toHaveLength(1)
    expect(issueCalls[0]?.body).toEqual({ input: { scopeKind: 'followup', scopeId: 'wi-entry-1' } })
    expect(Boolean(issueCalls[0]?.idempotencyKey)).toBe(true)

    // 令牌绝不写入 localStorage / sessionStorage / URL / history.state
    const persisted1 = JSON.stringify([localStorage, sessionStorage, window.location.href, window.history.state])
    expect(persisted1).not.toContain(token1)

    // 换领新入口：新幂等键、替换一次性链接、提示旧入口作废
    const reissueBtn = within(entrySlot).getByRole('button', { name: '换领患者随访入口' })
    expect(reissueBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(reissueBtn)
    await waitFor(() => {
      expect((within(entrySlot).getByLabelText('一次性随访链接') as HTMLInputElement).value).toBe(
        `${window.location.origin}/p/followup#${token2}`,
      )
    })
    expect(issueCalls).toHaveLength(2)
    expect(issueCalls[1]?.idempotencyKey).not.toBe(issueCalls[0]?.idempotencyKey)
    expect(within(entrySlot).getByText(/已换领新随访入口，旧入口/)).toBeTruthy()
    expect(entrySlot.textContent).not.toContain(token1)
    const persisted2 = JSON.stringify([localStorage, sessionStorage, window.location.href, window.history.state])
    expect(persisted2).not.toContain(token2)

    // 切换工作项后再切回：一次性链接只在内存中展示一次，切换即清空且不恢复
    const queue = screen.getByRole('region', { name: '随访队列' })
    await user.click(within(queue).getByRole('button', { name: /吴芳/ }))
    expect(within(entrySlot).queryByLabelText('一次性随访链接')).toBeNull()
    await user.click(within(queue).getByRole('button', { name: /周建国/ }))
    expect(within(entrySlot).queryByLabelText('一次性随访链接')).toBeNull()
  })

  it('loads authorized care_outreach_attempt records and original patient Q&A replies in right column without exposing internal IDs or tokens, and refreshes on longitudinal SSE', async () => {
    let eventController: ReadableStreamDefaultController<Uint8Array> | undefined
    const items: CareWorkItem[] = [
      makeWorkItem({
        workItemId: 'wi-outreach-1',
        patientId: 'pat-outreach-1',
        patientName: '合成郑秀兰',
        status: 'in-progress',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-10T01:00:00.000Z',
        deliveredAt: '2026-06-10T01:10:00.000Z',
        repliedAt: '2026-06-10T02:00:00.000Z',
        replyPayload: null,
      }),
    ]
    let attempts: CareOutreachAttempt[] = [
      {
        attemptId: 'attempt-internal-uuid-1',
        patientId: 'pat-outreach-1',
        workItemId: 'wi-outreach-1',
        closureId: null,
        outreachKind: 'phone-call',
        channel: 'manual-phone',
        triggerSource: 'manual-contact',
        status: 'read',
        generatedAt: '2026-06-10T01:10:00.000Z',
        sentAt: '2026-06-10T01:10:00.000Z',
        deliveredAt: '2026-06-10T01:10:00.000Z',
        readAt: '2026-06-10T01:30:00.000Z',
        repliedAt: null,
        cancelledAt: null,
        deliveryBasis: '电话核实并交付患者随访链接',
        deliveryReceiptRef: 'ContactRecord/contact-internal-1',
        deliveredByRoleId: 'practitioner-role-followup-nurse',
        recordedByRoleId: 'practitioner-role-followup-nurse',
        recordedByActorId: 'actor-followup-nurse',
        patientChannelSessionId: 'session-secret-internal-uuid',
        callConnected: true,
        callSummary: null,
        qaPayload: null,
        cancellationReason: null,
        createdAt: '2026-06-10T01:10:00.000Z',
        updatedAt: '2026-06-10T01:30:00.000Z',
      },
    ]

    let outreachReads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.includes('/api/his/v1/workspace/events')) {
        return new Response(new ReadableStream({
          start(controller) {
            eventController = controller
            controller.enqueue(new TextEncoder().encode('{"type":"ready","cursor":"1.tok"}\n'))
          },
        }))
      }
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:05:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/wi-outreach-1/outreach-attempts') && method === 'GET') {
        outreachReads += 1
        return new Response(JSON.stringify({ workItemId: 'wi-outreach-1', attempts }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/longitudinal/work-items') && method === 'GET') {
        return new Response(JSON.stringify({ workItems: items }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    const { container } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace locale="zh-CN" session={makeSession('followup-nurse')} />
      </QueryClientProvider>,
    )

    await within(screen.getByRole('region', { name: '工作项详情与处置' })).findByText('郑秀兰')
    const outreachSlot = container.querySelector('[data-slot="care-operations-outreach-records"]') as HTMLElement
    const repliesSlot = container.querySelector('[data-slot="care-operations-patient-replies"]') as HTMLElement
    expect(outreachSlot).not.toBeNull()
    expect(repliesSlot).not.toBeNull()

    // 初始展示人工联系交付记录与“患者已读”状态，不泄露内部 ID
    expect(await within(outreachSlot).findByText('电话核实并交付患者随访链接')).toBeTruthy()
    expect(within(outreachSlot).getByText('患者已读')).toBeTruthy()
    expect(container.textContent).not.toMatch(/attempt-internal-uuid-1|session-secret-internal-uuid|ContactRecord\/contact-internal-1/)

    // 患者在 H5 提交随访回复后，SSE longitudinal 失效触发外发与原始问答刷新
    const readsBefore = outreachReads
    attempts = [
      ...attempts,
      {
        attemptId: 'attempt-internal-uuid-2',
        patientId: 'pat-outreach-1',
        workItemId: 'wi-outreach-1',
        closureId: null,
        outreachKind: 'message',
        channel: 'patient-inbox',
        triggerSource: 'patient-channel-reply',
        status: 'replied',
        generatedAt: '2026-06-10T02:00:00.000Z',
        sentAt: '2026-06-10T02:00:00.000Z',
        deliveredAt: null,
        readAt: '2026-06-10T02:00:00.000Z',
        repliedAt: '2026-06-10T02:00:00.000Z',
        cancelledAt: null,
        deliveryBasis: null,
        deliveryReceiptRef: null,
        deliveredByRoleId: null,
        recordedByRoleId: null,
        recordedByActorId: 'system:patient-channel',
        patientChannelSessionId: 'session-secret-internal-uuid',
        callConnected: null,
        callSummary: null,
        qaPayload: {
          protocolTitleZh: '冠心病出院与门诊二级预防随访方案',
          timepointLabelZh: '计划生效后第 7 天',
          items: [
            {
              collectionItemId: 'chest-pain',
              labelZh: '近期是否有胸痛或胸闷加重',
              conceptCode: '29857009',
              presence: 'absent',
              rawAnswerText: '没有胸痛，服药规律',
            },
          ],
        },
        cancellationReason: null,
        createdAt: '2026-06-10T02:00:00.000Z',
        updatedAt: '2026-06-10T02:00:00.000Z',
      },
    ]
    eventController?.enqueue(new TextEncoder().encode(
      `${JSON.stringify({ type: 'invalidate', cursor: '2.tok', event: { family: 'longitudinal', subjectId: 'wi-outreach-1', revision: 2 } })}\n`,
    ))

    await waitFor(() => {
      expect(outreachReads).toBeGreaterThan(readsBefore)
    })
    expect(await within(repliesSlot).findByText('没有胸痛，服药规律')).toBeTruthy()
    expect(within(repliesSlot).getByText('近期是否有胸痛或胸闷加重')).toBeTruthy()
    expect(await within(outreachSlot).findByText('患者随访回复')).toBeTruthy()
    const replyStatusBadges = [...outreachSlot.querySelectorAll('[data-slot="badge"]')].map(node => node.textContent)
    expect(replyStatusBadges).toContain('患者已回复')
    expect(container.textContent).not.toMatch(/attempt-internal-uuid-2|session-secret-internal-uuid/)
    eventController?.close()
  })

  it('scopes record-contact, escalate, resolve, and entry-issue success cleanup to the submitted work item so switching patients while pending preserves the new patient draft', async () => {
    const user = userEvent.setup()
    let items: CareWorkItem[] = [
      makeWorkItem({
        workItemId: 'wi-patient-a',
        patientId: 'pat-a',
        patientName: '合成张伟',
        status: 'pending-contact',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-09T02:00:00.000Z',
        revision: 1,
      }),
      makeWorkItem({
        workItemId: 'wi-patient-b',
        patientId: 'pat-b',
        patientName: '合成李梅',
        status: 'pending-contact',
        claimedByRoleId: 'practitioner-role-followup-nurse',
        claimedAt: '2026-06-09T02:05:00.000Z',
        revision: 1,
      }),
    ]

    let listReads = 0
    let resolveIssueA: ((response: Response) => void) | undefined
    let resolveContactA: ((response: Response) => void) | undefined
    let resolveEscalateA: ((response: Response) => void) | undefined
    let resolveResolveA: ((response: Response) => void) | undefined

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.includes('/api/his/v1/workspace/events')) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"type":"ready","cursor":"1.tok"}\n'))
          },
        }))
      }
      if (url.includes('/api/his/v1/workspace/clock')) {
        return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.includes('/outreach-attempts') && method === 'GET') {
        const workItemId = url.includes('wi-patient-b') ? 'wi-patient-b' : 'wi-patient-a'
        return new Response(JSON.stringify({ workItemId, attempts: [] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/longitudinal/work-items') && method === 'GET') {
        listReads += 1
        return new Response(JSON.stringify({ workItems: items }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.endsWith('/api/his/v1/identity/patient-channel/entries') && method === 'POST') {
        return await new Promise<Response>((resolve) => {
          resolveIssueA = resolve
        })
      }
      if (url.endsWith('/wi-patient-a/record-contact') && method === 'POST') {
        return await new Promise<Response>((resolve) => {
          resolveContactA = resolve
        })
      }
      if (url.endsWith('/wi-patient-a/escalate') && method === 'POST') {
        return await new Promise<Response>((resolve) => {
          resolveEscalateA = resolve
        })
      }
      if (url.endsWith('/wi-patient-a/resolve') && method === 'POST') {
        return await new Promise<Response>((resolve) => {
          resolveResolveA = resolve
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    })

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <CareOperationsWorkspace locale="zh-CN" session={makeSession('followup-nurse')} />
      </QueryClientProvider>,
    )

    const queue = screen.getByRole('region', { name: '随访队列' })
    const detail = screen.getByRole('region', { name: '工作项详情与处置' })
    await within(detail).findByText('张伟')

    // 1. 患者 A 提交联系记录（请求挂起）-> 切到患者 B 开始填写交付依据与电话核实摘要 -> A 成功回调不得清空 B 表单，且仍触发列表刷新
    await user.click(within(detail).getByRole('button', { name: '登记联系记录' }))
    await waitFor(() => expect(resolveContactA).toBeDefined())

    await user.click(within(queue).getByRole('button', { name: /李梅/ }))
    await within(detail).findByText('李梅')
    const outcomeSelect = within(detail).getByRole('combobox', { name: '联系结果' })
    outcomeSelect.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: '电话核实' }))
    await user.click(within(detail).getByRole('checkbox', { name: '同步标记随访入口已交付' }))
    await user.type(within(detail).getByLabelText('交付依据'), '患者B交付依据')
    await user.type(within(detail).getByLabelText('电话核实摘要'), '患者B电话核实摘要')

    const readsBeforeContact = listReads
    items = items.map(item => item.workItemId === 'wi-patient-a' ? { ...item, revision: 2 } : item)
    await act(async () => {
      resolveContactA!(new Response(JSON.stringify(makeCommandReceipt('audit-contact-a', items[0]!)), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      }))
    })
    await waitFor(() => expect(listReads).toBeGreaterThan(readsBeforeContact))
    expect((within(detail).getByLabelText('交付依据') as HTMLInputElement).value).toBe('患者B交付依据')
    expect((within(detail).getByLabelText('电话核实摘要') as HTMLTextAreaElement).value).toBe('患者B电话核实摘要')
    expect(within(detail).getByRole('checkbox', { name: '同步标记随访入口已交付' }).getAttribute('aria-checked')).toBe('true')

    // 2. 患者 A 提交升级（请求挂起）-> 切到患者 B 输入升级原因 -> A 升级成功不得清空 B 升级原因
    await user.click(within(queue).getByRole('button', { name: /张伟/ }))
    await within(detail).findByText('张伟')
    await user.type(within(detail).getByLabelText('升级原因'), '患者A胸闷')
    await user.click(within(detail).getByRole('button', { name: '升级给责任医生' }))
    await waitFor(() => expect(resolveEscalateA).toBeDefined())

    await user.click(within(queue).getByRole('button', { name: /李梅/ }))
    await within(detail).findByText('李梅')
    await user.type(within(detail).getByLabelText('升级原因'), '患者B待医生评估')

    const readsBeforeEscalate = listReads
    items = items.map(item => item.workItemId === 'wi-patient-a' ? { ...item, status: 'pending-escalation', revision: 3 } : item)
    await act(async () => {
      resolveEscalateA!(new Response(JSON.stringify(makeCommandReceipt('audit-escalate-a', items[0]!)), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      }))
    })
    await waitFor(() => expect(listReads).toBeGreaterThan(readsBeforeEscalate))
    expect((within(detail).getByLabelText('升级原因') as HTMLInputElement).value).toBe('患者B待医生评估')

    // 3. 患者 A 签发入口（请求挂起）-> 切到患者 B -> A 签发成功不得将 A 的一次性链接展示到 B
    await user.click(within(queue).getByRole('button', { name: /张伟/ }))
    await within(detail).findByText('张伟')
    await user.click(within(detail).getByRole('button', { name: '签发患者随访入口' }))
    await waitFor(() => expect(resolveIssueA).toBeDefined())

    await user.click(within(queue).getByRole('button', { name: /李梅/ }))
    await within(detail).findByText('李梅')
    await act(async () => {
      resolveIssueA!(new Response(JSON.stringify({
        auditId: 'audit-issue-a',
        data: {
          sessionId: 'sess-a',
          scopeKind: 'followup',
          scopeId: 'wi-patient-a',
          expiresAt: '2026-06-17T02:00:00.000Z',
        },
        effects: [],
        entryPath: '/p/followup#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        entryToken: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        requestId: 'req-issue-a',
        warnings: [],
      }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      }))
    })
    expect(within(detail).queryByLabelText('一次性随访链接')).toBeNull()

    // 4. 患者 A 提交结案（请求挂起）-> 切到患者 B 输入结案说明 -> A 结案成功不得清空 B 结案说明
    await user.click(within(queue).getByRole('button', { name: /张伟/ }))
    await within(detail).findByText('张伟')
    await user.type(within(detail).getByLabelText('结案说明'), '患者A已完成随访')
    await user.click(within(detail).getByRole('button', { name: '处置结案' }))
    await waitFor(() => expect(resolveResolveA).toBeDefined())

    await user.click(within(queue).getByRole('button', { name: /李梅/ }))
    await within(detail).findByText('李梅')
    await user.type(within(detail).getByLabelText('结案说明'), '患者B结案草稿')

    const readsBeforeResolve = listReads
    items = items.map(item => item.workItemId === 'wi-patient-a' ? { ...item, status: 'resolved', revision: 4 } : item)
    await act(async () => {
      resolveResolveA!(new Response(JSON.stringify(makeCommandReceipt('audit-resolve-a', items[0]!)), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      }))
    })
    await waitFor(() => expect(listReads).toBeGreaterThan(readsBeforeResolve))
    expect((within(detail).getByLabelText('结案说明') as HTMLTextAreaElement).value).toBe('患者B结案草稿')
  }, 15_000)
})
