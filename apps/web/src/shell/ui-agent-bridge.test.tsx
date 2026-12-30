// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Button } from '@clinmesh/ui/components/button'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Tabs, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { withSource } from '@clinmesh/ui/lib/ui-sdk-bridge'
import userEvent from '@testing-library/user-event'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AgentAction } from '@ui-sdk/react/agent'
import { useState } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { InpatientConfirmation } from './inpatient-confirmation.tsx'
import { InpatientWriteRecovery } from './inpatient-write-recovery.tsx'

type RegisterToolsAllow = (step: AgentAction, options: { signal: AbortSignal; targets: readonly HTMLElement[] }) => boolean | Promise<boolean>

interface RegisteredWebMcpTool {
  name: string
  execute: (input: unknown, context?: { signal?: AbortSignal }) => Promise<unknown> | unknown
}

const captured = vi.hoisted(() => ({
  allow: undefined as RegisterToolsAllow | undefined,
  tools: new Map<string, RegisteredWebMcpTool>(),
}))

vi.mock('@ui-sdk/react/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ui-sdk/react/agent')>()
  return {
    ...actual,
    registerTools: (
      agent: Parameters<typeof actual.registerTools>[0],
      options: Parameters<typeof actual.registerTools>[1],
    ) => {
      captured.allow = options.allow
      return actual.registerTools(agent, options)
    },
  }
})

let bridge: (typeof import('./ui-agent-bridge.ts'))['clinmeshUiAgentBridge']
let clinmeshUiAgentBridge: typeof bridge
let isElementOnSingleTrackSurface: (typeof import('./ui-agent-bridge.ts'))['isElementOnSingleTrackSurface']
let useActiveEncounterStore: (typeof import('./active-encounter-context.tsx'))['useActiveEncounterStore']
let previousModelContextDescriptor: PropertyDescriptor | undefined

beforeAll(async () => {
  previousModelContextDescriptor = Object.getOwnPropertyDescriptor(document, 'modelContext')
  Object.defineProperty(document, 'modelContext', {
    configurable: true,
    value: {
      registerTool: async (tool: RegisteredWebMcpTool) => {
        captured.tools.set(tool.name, tool)
      },
    },
  })
  const mod = await import('./ui-agent-bridge.ts')
  bridge = mod.clinmeshUiAgentBridge
  clinmeshUiAgentBridge = bridge
  isElementOnSingleTrackSurface = mod.isElementOnSingleTrackSurface
  useActiveEncounterStore = (await import('./active-encounter-context.tsx')).useActiveEncounterStore
})

afterEach(() => {
  cleanup()
  bridge.setConfirmPolicy('deny')
})

afterAll(() => {
  if (previousModelContextDescriptor) {
    Object.defineProperty(document, 'modelContext', previousModelContextDescriptor)
  } else {
    Reflect.deleteProperty(document, 'modelContext')
  }
})

describe('ui-agent-bridge WebMCP confirmation gate', () => {
  async function expectDoctorOnly(label: string) {
    const button = screen.getByRole('button', { name: label })
    const child = button.firstElementChild ?? button.appendChild(document.createElement('span'))
    const ref = bridge.snapshot().find(entry => entry.label === label)!.ref
    const gate = (target: Element, action: string, args: string[]) => captured.allow!(
      { component: 'button', ref, action, args },
      { signal: new AbortController().signal, targets: [target as HTMLElement] },
    )
    const attempts = {
      press: async () => (await bridge.act({ steps: [{ ref: label, action: 'press' }] })).result.ok,
      webmcp: async () => (await captured.tools.get('act')!.execute({ steps: [{ ref, action: 'press' }] }) as { ok: boolean }).ok,
      webmcpLabel: async () => {
        const before = bridge.getConfirmLog().length
        const confirmAttr = button.getAttribute('data-agent-confirm')
        const expectedMessage = confirmAttr ? `The person said no to "${confirmAttr}".` : `The app refused press on ${ref}.`
        const result = await captured.tools.get('act')!.execute({ steps: [{ ref: label, action: 'press' }] })
        expect(result).toMatchObject({ ok: false, error: { message: expectedMessage } })
        expect(bridge.getConfirmLog().slice(before)).toEqual([expect.objectContaining({
          ref, approved: false, confirm: '请由本人核对并操作该控件，助手只能定位与说明。',
        })])
        return (result as { ok: boolean }).ok
      },
      click: async () => (await bridge.act({ steps: [{ ref, action: 'click' }] })).result.ok,
      navigate: async () => (await bridge.navigate(label)).ok,
      child: () => gate(child, 'click', []),
      enter: () => gate(button, 'keyDown', ['Enter']),
      space: () => gate(button, 'keyDown', [' ']),
    }
    for (const [path, attempt] of Object.entries(attempts)) {
      button.removeAttribute('data-agent-highlight')
      expect(await attempt(), path).toBe(false)
      expect(button.getAttribute('data-agent-highlight'), path).toBe('true')
    }
    return button
  }

  it('WebMCP 对同名拒绝按钮要求精确引用，不猜测高亮目标', async () => {
    const reject = vi.fn()
    render(<main><Button agentResponsibility onClick={reject}>拒绝</Button><Button agentResponsibility onClick={reject}>拒绝</Button></main>)
    const result = await captured.tools.get('act')!.execute({ steps: [{ ref: '拒绝', action: 'press' }] })
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('Use a ref') } })
    expect(document.querySelector('[data-agent-highlight]')).toBeNull()
    expect(reject).not.toHaveBeenCalled()
  })

  it('助手可以展开待批准详情，但拒绝提议只能由医生操作', async () => {
    const { ClinicalSignBar } = await import('../features/clinical-proposal/clinical-sign-bar.tsx')
    const reject = vi.fn().mockResolvedValue(undefined)
    const approve = vi.fn()
    const now = '2026-08-24T01:00:00.000Z'
    render(<main><ClinicalSignBar changeset={null} locale="zh-CN" onPreviewSign={vi.fn()} onSign={vi.fn()}
      onApproveActionProposals={approve} onRejectActionProposal={reject} pendingActionProposals={[{
        proposalId: '00000000-0000-4000-8000-000000000001', operationId: 'outpatient.encounter.complete',
        commandOperation: 'outpatient.encounter.complete', operationSummary: '申请复测血压', ownerModule: 'outpatient',
        approvalMode: 'batch', allowedRoles: ['outpatient-doctor'], status: 'pending', subjectKind: 'outpatient',
        subjectId: 'case-1', patientId: 'pat-1', input: {}, expectedVersions: {}, proposedByActorId: 'agent-1',
        delegatedPractitionerRoleId: 'pr-doc-1', agentGrantId: null, delegatingActorId: 'doc-1', delegatedSessionId: null,
        rationale: '复测血压', decidedByActorId: null, decidedByPractitionerRoleId: null, decidedAt: null, decisionNote: null,
        executionActorId: null, executionIdempotencyKey: 'idem-prop-1', receipt: null, error: null, createdAt: now, updatedAt: now,
      }]} /></main>)
    bridge.setConfirmPolicy('allow')
    expect((await bridge.act({ steps: [{ ref: '待批准 1', action: 'press' }] })).result.ok).toBe(true)
    expect(await screen.findByText('申请复测血压')).toBeTruthy()
    const button = await expectDoctorOnly('拒绝')
    expect(reject).not.toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
    fireEvent.click(button)
    expect(reject).toHaveBeenCalledExactlyOnceWith('00000000-0000-4000-8000-000000000001')
  })

  it('旧私稿横幅「迁入/丢弃」拒绝助手代点并高亮，人工点击才触发迁入或清除', async () => {
    const { LegacyDraftMigrationBanner } = await import('../features/outpatient/legacy-draft-migration-banner.tsx')
    const key = `clinmesh.outpatient-investigation.prescription:v1:${JSON.stringify(['actor', 'case-legacy-gate', 'enc-legacy-gate', 'prescription'])}`
    sessionStorage.setItem(key, JSON.stringify({ version: 1, dirty: true, mode: 'no-medication', items: [] }))
    const onMigrate = vi.fn().mockResolvedValue({})
    try {
      render(
        <main>
          <LegacyDraftMigrationBanner
            caseId="case-legacy-gate"
            encounterId="enc-legacy-gate"
            changeset={null}
            locale="zh-CN"
            onMigrate={onMigrate}
          />
        </main>,
      )
      bridge.setConfirmPolicy('allow')
      const migrateBtn = await expectDoctorOnly('迁入')
      const discardBtn = await expectDoctorOnly('丢弃')
      expect(onMigrate).not.toHaveBeenCalled()
      expect(sessionStorage.getItem(key)).not.toBeNull()
      fireEvent.click(migrateBtn)
      await waitFor(() => expect(onMigrate).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
      expect(discardBtn).toBeTruthy()
    } finally {
      sessionStorage.removeItem(key)
    }
  })

  it('门诊已采纳检查行「移除」与专病组套「套用专病组套」／表尾组套胶囊拒绝助手代点并高亮', async () => {
    const { OutpatientInvestigationDraftList } = await import('../features/outpatient/outpatient-investigation-draft-list.tsx')
    const { OrderSetQuickChips, OrderSetSelectorBar, useOrderSetApplier } = await import('../features/pharmacy/order-set-selector.tsx')
    const onRemove = vi.fn()
    const onApply = vi.fn().mockResolvedValue({ addedCount: 0, reviewCount: 0 })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    function InlineChipsProbe() {
      const applier = useOrderSetApplier({
        itemKinds: ['laboratory', 'examination'],
        locale: 'zh-CN',
        onApply,
        target: { scope: 'outpatient', caseId: 'case-order-set-gate' },
      })
      return <OrderSetQuickChips applier={applier} />
    }
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <main>
            <OutpatientInvestigationDraftList
              adoptedRows={[{ rowId: 'row-cbc', title: '血常规' }]}
              agentAddRows={[]}
              emptyText="暂无"
              group={undefined}
              investigationKind="laboratory"
              locale="zh-CN"
              onAdoptDraft={vi.fn()}
              onDismissDraft={vi.fn()}
              onRemoveAdoptedRow={onRemove}
              onUndoTurn={vi.fn()}
              readOnly={false}
              regionLabel="待签批检验"
            />
            <OrderSetSelectorBar
              draftDestination="changeset"
              itemKinds={['laboratory', 'examination']}
              locale="zh-CN"
              onApply={onApply}
              target={{ scope: 'outpatient', caseId: 'case-order-set-gate' }}
            />
            <InlineChipsProbe />
          </main>
        </QueryClientProvider>,
      )
      bridge.setConfirmPolicy('allow')
      const removeBtn = await expectDoctorOnly('移除 血常规')
      expect(onRemove).not.toHaveBeenCalled()
      fireEvent.click(removeBtn)
      expect(onRemove).toHaveBeenCalledExactlyOnceWith('row-cbc')

      await expectDoctorOnly('套用专病组套')
      await expectDoctorOnly('套用组套 胸痛首诊急查')
      expect(onApply).not.toHaveBeenCalled()
    } finally {
      queryClient.clear()
    }
  })

  it('住院医嘱目录候选拒绝助手代点并高亮，零 changeset.edit 写入，人工仍可加入', async () => {
    const { mountSingleTrack, cleanupSingleTrack } = await import('../features/inpatient/inpatient-single-track.fixture.tsx')
    const state = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true })
    const user = userEvent.setup()
    try {
      await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
      await user.type(screen.getByRole('textbox', { name: '医嘱项目' }), '合成药品')
      const candidate = await screen.findByRole('button', { name: '选择合成药品' })
      await waitFor(() => expect(candidate).toHaveProperty('disabled', false))
      const writesBefore = state.posts.length
      bridge.setConfirmPolicy('allow')
      await expectDoctorOnly('选择合成药品')
      expect(state.posts).toHaveLength(writesBefore)
      expect(state.readChangeset()).toBeNull()
      await user.click(candidate)
      await waitFor(() => expect(state.readChangeset()?.groups).toHaveLength(1))
      expect(state.posts).toHaveLength(writesBefore + 1)
    } finally {
      cleanupSingleTrack()
    }
  })

  it('住院出院草稿单轨属性与桥接选择器一致，阻断容器内字段代填', async () => {
    const { InpatientDischargeDraft } = await import('../features/inpatient/inpatient-discharge-draft.tsx')
    const { inpatientAdmissionSchema } = await import('@clinmesh/contracts/inpatient')
    const admission = inpatientAdmissionSchema.parse({
      id: 'adm-discharge-gate',
      patientId: 'pat-1',
      patientName: '合成患者',
      inpatientNumber: 'ZY-998',
      admissionRoute: 'direct',
      wardId: 'ward-1',
      organizationId: 'org-1',
      status: 'admitted',
      financialStatus: 'open',
      recordStatus: 'open',
      registeredAt: '2026-11-03T00:00:00Z',
      depositFen: 0,
      chargesFen: 0,
      versionId: '1',
    })
    render(
      <main>
        <InpatientDischargeDraft admission={admission} disabled={false} locale="zh-CN" />
      </main>,
    )
    const section = screen.getByRole('region', { name: '待签批出院医嘱' })
    expect(section.getAttribute('data-agent-single-track')).toBe('true')
    expect(isElementOnSingleTrackSurface(section)).toBe(true)

    const extraInput = document.createElement('input')
    extraInput.setAttribute('aria-label', '出院外层附加说明')
    section.appendChild(extraInput)
    const staged = await bridge.stage([{ ref: '出院外层附加说明', value: '助手尝试代填出院说明' }])
    expect(staged.applied).toEqual([])
    expect(staged.blockedBoundary).toEqual([
      expect.objectContaining({
        ref: '出院外层附加说明',
        code: 'FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE',
      }),
    ])
    expect(extraInput.value).toBe('')
  })

  it('门诊复诊「开始复诊」与「确认签署并完诊」拒绝助手代点并高亮，零写请求，人工点击后才推进与签署', async () => {
    const { DoctorWorkspace } = await import('../features/outpatient/doctor-case-controller.tsx')
    const {
      commandResponse,
      createMediaQueryList,
      doctorPresentation,
      doctorSession,
      doctorTriage,
      openRoleWorkspaceTab,
      pagination,
    } = await import('./role-workspaces.fixture.ts')

    let status: 'awaiting-revisit' | 'revisit-draft' | 'awaiting-medication-payment' = 'awaiting-revisit'
    const startRevisitCalls: string[] = []
    const signCalls: string[] = []
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male' as const,
      id: 'patient-revisit-gate',
      identifier: 'CM-SYN-998',
      name: '合成复诊患者',
      synthetic: true,
      versionId: '1',
    }
    const drafts = {
      document: {
        assessment: '甲型流感，生命体征稳定。',
        composition: { id: 'composition-draft-1', resourceType: 'Composition' as const },
        medicationRequestIds: ['medication-request-1'],
        plan: '口服抗病毒药物，对症处理，必要时复诊。',
        version: 1,
      },
      prescription: {
        id: 'prescription-1',
        items: [{
          doseText: '75 mg',
          frequencyCode: 'BID',
          medicationId: 'medication-oseltamivir',
          medicationRequestId: 'medication-request-1',
          quantity: 10,
          routeCode: 'PO',
          versionId: '1',
        }],
        number: 'CM-RX-20260824-0998',
        status: 'draft' as const,
        version: 1,
      },
      revisit: {
        conditionId: 'condition-1',
        conditionVersion: '1',
        diagnosis: { code: 'J10.1', display: '甲型流感' },
        version: 1,
      },
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    vi.stubGlobal('matchMedia', vi.fn((query: string) => createMediaQueryList(query)))
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    vi.stubGlobal('scrollTo', vi.fn())
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          laboratory: [],
          medications: [{
            allowedCombinationIds: [],
            allowedCourseDays: [5],
            allowedDoseTexts: ['75 mg'],
            allowedFrequencyCodes: ['BID'],
            allowedQuantities: [10],
            allowedRouteCodes: ['PO'],
            defaultCourseDays: 5,
            defaultDoseText: '75 mg',
            defaultFrequencyCode: 'BID',
            defaultQuantity: 10,
            defaultRouteCode: 'PO',
            id: 'medication-oseltamivir',
            nameEn: 'Oseltamivir capsules',
            nameZh: '磷酸奥司他韦胶囊',
            priceFen: 7600,
            version: 1,
          }],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        const view = url.searchParams.get('view')
        const inWaiting = status === 'awaiting-revisit'
        const inActive = status === 'revisit-draft'
        const show = (view === 'waiting' && inWaiting) || (view !== 'waiting' && inActive)
        return Response.json({
          items: show ? [{
            registrationNumber: null,
            caseId: 'case-revisit-gate',
            diagnosticReportId: 'diagnostic-report-1',
            encounterId: 'encounter-revisit-gate',
            encounterVersion: status === 'awaiting-revisit' ? '5' : '6',
            patient,
            presentation: doctorPresentation,
            status,
            taskId: 'task-revisit-gate',
            taskVersion: status === 'awaiting-revisit' ? '1' : '2',
            triage: doctorTriage,
          }] : [],
          ...pagination(show ? 1 : 0),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-revisit-gate') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-revisit-gate',
          ...(status !== 'awaiting-revisit' ? { drafts } : {}),
          encounter: {
            id: 'encounter-revisit-gate',
            status: status === 'awaiting-medication-payment' ? 'completed' : 'in-progress',
            versionId: status === 'awaiting-revisit' ? '5' : status === 'revisit-draft' ? '6' : '7',
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          report: {
            id: 'diagnostic-report-1',
            results: [{ code: '80382-5', interpretation: 'POS', value: true }],
            status: 'final',
          },
          status,
          taskId: 'task-revisit-gate',
          taskVersion: status === 'awaiting-revisit' ? '1' : status === 'revisit-draft' ? '2' : '3',
          triage: doctorTriage,
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-revisit-gate/actions/start-revisit') {
        startRevisitCalls.push(url.pathname)
        status = 'revisit-draft'
        return Response.json(commandResponse({ encounterVersion: '6', status, taskVersion: '2' }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-revisit-gate/actions/preview-sign') {
        return Response.json(commandResponse({
          commitToken: 'clinical-sign-token-998',
          expiresAt: '2026-08-24T08:05:00.000Z',
          medicationTotalFen: 7600,
          previewId: 'clinical-sign-preview-998',
          summary: {
            diagnosis: { code: 'J10.1', display: '甲型流感' },
            document: {
              assessment: '甲型流感，生命体征稳定。',
              plan: '口服抗病毒药物，对症处理，必要时复诊。',
            },
            medications: [{
              medicationId: 'medication-oseltamivir',
              medicationRequestId: 'medication-request-1',
              nameEn: 'Oseltamivir capsules',
              nameZh: '磷酸奥司他韦胶囊',
              quantity: 10,
              subtotalFen: 7600,
              unitPriceFen: 760,
            }],
          },
        }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-revisit-gate/actions/sign-and-complete') {
        signCalls.push(url.pathname)
        status = 'awaiting-medication-payment'
        return Response.json(commandResponse({
          bundleId: 'bundle-998',
          chargeItemId: 'charge-medication-998',
          compositionId: 'composition-998',
          encounterId: 'encounter-revisit-gate',
          encounterVersion: '7',
          provenanceId: 'provenance-998',
          status,
        }))
      }
      if (url.pathname.startsWith('/api/his/v1/')) {
        return Response.json({ items: [] })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    const user = userEvent.setup()
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <main>
            <DoctorWorkspace locale="zh-CN" session={doctorSession} />
          </main>
        </QueryClientProvider>,
      )

      await user.click(await screen.findByRole('tab', { name: '待诊' }))
      const startRevisitBtn = await screen.findByRole('button', { name: '开始复诊' })
      expect(startRevisitBtn).toBeTruthy()

      bridge.setConfirmPolicy('allow')
      await expectDoctorOnly('开始复诊')
      expect(startRevisitCalls).toEqual([])

      fireEvent.click(startRevisitBtn)
      await waitFor(() => expect(startRevisitCalls).toHaveLength(1))
      await waitFor(() => expect(screen.getByRole('tab', { name: '在诊' }).getAttribute('aria-selected')).toBe('true'))

      await openRoleWorkspaceTab(user, '诊断')
      const previewSignBtn = await screen.findByRole('button', { name: '预览签署' })
      await expectDoctorOnly('预览签署')
      fireEvent.click(previewSignBtn)

      const confirmSignBtn = await screen.findByRole('button', { name: '确认签署并完诊' })
      expect(confirmSignBtn.getAttribute('data-agent-confirm')).toBe('确认签署并完诊')
      await expectDoctorOnly('确认签署并完诊')
      expect(signCalls).toEqual([])

      fireEvent.click(confirmSignBtn)
      await waitFor(() => expect(signCalls).toHaveLength(1))
    } finally {
      queryClient.clear()
      vi.unstubAllGlobals()
    }
  })

  it('无同槽草稿时助手不能修改后重签，医生点击只创建一份新稿', async () => {
    const { DownstreamReturnPanel } = await import('../features/clinical-proposal/downstream-return-panel.tsx')
    const resubmit = vi.fn().mockResolvedValue(undefined)
    render(<main><DownstreamReturnPanel changesetId="cs" locale="zh-CN" onResubmit={resubmit} groups={[{
      groupId: 'signed-prescription', groupKind: 'prescription-sheet', investigationKind: null, orderAction: null,
      stepNo: 3, createdSeq: 4, status: 'committed', executionBinding: 'internal-command', payload: { items: [] },
      lockedFieldPaths: [], agentDrafts: [], downstreamStatusSeq: 1, downstreamStatus: 'returned', downstreamSource: 'internal-pharmacist-review',
      downstreamReason: '核对疗程', returnResolution: null, createdAt: '2026-08-24T01:00:00.000Z', updatedAt: '2026-08-24T01:01:00.000Z',
    }]} /></main>)
    bridge.setConfirmPolicy('allow')
    const button = await expectDoctorOnly('修改后重签')
    expect(resubmit).not.toHaveBeenCalled()
    fireEvent.click(button)
    expect(resubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ groupId: 'return-4', groupKind: 'prescription-sheet' }))
  })

  it.each(['direct-toggle', 'webmcp-toggle', 'direct-setPressed', 'webmcp-setPressed', 'navigate'] as const)('真实医嘱时效在 %s 路径拒绝代填且零编辑请求，人工仍可保存', async path => {
    const { mountSingleTrack, cleanupSingleTrack } = await import('../features/inpatient/inpatient-single-track.fixture.tsx')
    const state = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
    try {
      await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
      await user.type(screen.getByRole('textbox', { name: '医嘱项目' }), '合成药品')
      await user.click(await screen.findByRole('button', { name: '选择合成药品' }))
      await user.click(screen.getByRole('button', { name: '完成选择' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const temporary = await screen.findByRole('button', { name: '临时' })
      await waitFor(() => expect(temporary).toHaveProperty('disabled', false))
      const group = bridge.snapshot().find(item => item.component === 'toggle' && item.label === '医嘱时效')!
      expect(group).toBeDefined()
      const writes = state.posts.length
      bridge.setConfirmPolicy('allow')
      const steps = [{ ref: path.endsWith('setPressed') ? '临时' : group.ref, action: path.endsWith('setPressed') ? 'setPressed' : 'toggle', args: path.endsWith('setPressed') ? [true] : ['temporary'] }]
      const result = path === 'navigate' ? await bridge.navigate('临时') : path.startsWith('webmcp')
        ? await captured.tools.get('act')!.execute({ steps }) as { ok: boolean }
        : (await bridge.act({ steps })).result
      expect(result.ok).toBe(false)
      expect(state.posts).toHaveLength(writes)
      expect(state.readChangeset()?.groups[0]?.payload.duration).toBe('long')
      expect(temporary.getAttribute('aria-pressed')).toBe('false')
      await user.click(temporary)
      await waitFor(() => expect(state.readChangeset()?.groups[0]?.payload.duration).toBe('temporary'))
      expect(state.posts).toHaveLength(writes + 1)
    } finally { cleanupSingleTrack() }
  })

  it.each(['direct-toggle', 'webmcp-toggle', 'direct-setPressed', 'webmcp-setPressed', 'navigate'] as const)('单轨中未标记的临床 ToggleGroup 在 %s 路径也拒绝修改，保留辅助切换', async path => {
    const changed = vi.fn(), filtered = vi.fn()
    render(<main data-agent-single-track="true"><ToggleGroup aria-label="临床时效" defaultValue={['long']} onValueChange={changed}>
      <ToggleGroupItem value="long">长期</ToggleGroupItem><ToggleGroupItem value="temporary">临时</ToggleGroupItem>
    </ToggleGroup><section data-agent-search="true"><ToggleGroup aria-label="目录筛选" defaultValue={['all']} onValueChange={filtered}>
      <ToggleGroupItem value="all">全部项目</ToggleGroupItem><ToggleGroupItem value="available">可用项目</ToggleGroupItem>
    </ToggleGroup></section></main>)
    const clinicalRef = bridge.snapshot().find(item => item.component === 'toggle' && item.label === '临床时效')!.ref
    const pressed = path.endsWith('setPressed')
    const input = { steps: [{ ref: pressed ? '临时' : clinicalRef, action: pressed ? 'setPressed' : 'toggle', args: pressed ? [true] : ['temporary'] }] }
    const denied = path === 'navigate' ? await bridge.navigate('临时') : path.startsWith('webmcp')
      ? await captured.tools.get('act')!.execute(input) as { ok: boolean } : (await bridge.act(input)).result
    expect(denied.ok).toBe(false)
    expect(changed).not.toHaveBeenCalled()
    const safeRef = bridge.snapshot().find(item => item.component === 'toggle' && item.label === '目录筛选')!.ref
    const safeInput = { steps: [{ ref: pressed ? '可用项目' : safeRef, action: pressed ? 'setPressed' : 'toggle', args: pressed ? [true] : ['available'] }] }
    const allowed = path === 'navigate' ? await bridge.navigate('可用项目') : path.startsWith('webmcp')
      ? await captured.tools.get('act')!.execute(safeInput) as { ok: boolean } : (await bridge.act(safeInput)).result
    expect(allowed.ok).toBe(true)
    expect(filtered).toHaveBeenCalledTimes(1)
  })

  it.each(['direct', 'webmcp'] as const)('父组件代理的等价标签在 %s 路径拒绝责任按钮，保留只读按钮', async path => {
    const submit = vi.fn(), read = vi.fn()
    render(<main><Collapsible defaultOpen><CollapsibleTrigger>操作面板</CollapsibleTrigger><CollapsiblePanel>
      <Button agentResponsibility onClick={submit}><span>Confirm cancellation</span><span aria-hidden="true">!</span></Button>
      <Button agentResponsibility onClick={submit}>Résumé Straße</Button>
      <Button onClick={read}>View details</Button>
    </CollapsiblePanel></Collapsible></main>)
    const ref = bridge.snapshot().find(item => item.component === 'collapsible')!.ref
    const execute = async (label: string) => {
      const input = { steps: [{ ref, action: 'press', args: [label] }] }
      return path === 'direct' ? (await bridge.act(input)).result : await captured.tools.get('act')!.execute(input) as { ok: boolean }
    }
    for (const label of ['Confirm cancellation', 'confirm cancellation', 'cancellation', 'Confirm the cancellation', 'resume strasse']) {
      expect((await execute(label)).ok, label).toBe(false)
      expect(submit).not.toHaveBeenCalled()
    }
    expect(screen.getByRole('button', { name: 'Résumé Straße' }).getAttribute('data-agent-highlight')).toBe('true')
    expect((await execute('view details')).ok).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm cancellation' }))
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('无法确定代理激活的真实目标时拒绝执行', async () => {
    render(<Collapsible defaultOpen><CollapsibleTrigger>空面板</CollapsibleTrigger><CollapsiblePanel /></Collapsible>)
    const ref = bridge.snapshot().find(item => item.component === 'collapsible')!.ref
    expect(await captured.allow!({ component: 'collapsible', ref, action: 'press', args: ['unresolved'] }, { signal: new AbortController().signal, targets: [] })).toBe(false)
  })

  it('责任页签按 value 激活时检查真实页签标记，不被父 Tabs 代理绕过', async () => {
    const changed = vi.fn()
    render(<main><Tabs defaultValue="read" onValueChange={changed}><TabsList aria-label="操作页签">
      <TabsTrigger value="read">查看资料</TabsTrigger><TabsTrigger value="commit" data-agent-responsibility="">执行责任</TabsTrigger>
    </TabsList></Tabs></main>)
    const tabsRef = bridge.snapshot().find(item => item.component === 'tabs')!.ref
    const result = await captured.tools.get('act')!.execute({ steps: [{ ref: tabsRef, action: 'setValue', args: ['commit'] }] }) as { ok: boolean }
    expect(result.ok).toBe(false)
    expect(changed).not.toHaveBeenCalled()
    expect(screen.getByRole('tab', { name: '执行责任' }).getAttribute('data-agent-highlight')).toBe('true')
  })

  it('责任字段的值修改与 stage 也拒绝并高亮，不被单轨预过滤或代填绕过', async () => {
    const changed = vi.fn()
    render(<main><section data-agent-responsibility=""><Input aria-label="责任字段" onChange={changed} /></section></main>)
    const staged = await bridge.stage([{ ref: '责任字段', value: '不可保存' }])
    expect(staged.applied).toEqual([])
    expect(screen.getByRole('textbox')).toHaveProperty('value', '')
    expect(changed).not.toHaveBeenCalled()
    expect(document.querySelector('section')?.getAttribute('data-agent-highlight')).toBe('true')
    document.querySelector('main')!.setAttribute('data-agent-single-track', 'true')
    const result = await bridge.act({ steps: [{ ref: '责任字段', action: 'setValue', args: ['不可保存'] }] })
    expect(result.result.ok).toBe(false)
    expect(changed).not.toHaveBeenCalled()
  })

  it.each(['direct', 'webmcp', 'navigate'] as const)('真实目标祖先标记阻断 %s 激活与导航回退，只高亮且不提交', async path => {
    const onSubmit = vi.fn()
    render(<main><section data-agent-responsibility=""><Button onClick={onSubmit}><span>责任操作图标</span></Button></section></main>)
    bridge.setConfirmPolicy('allow')
    const result = path === 'navigate' ? await bridge.navigate('责任操作图标')
      : path === 'webmcp' ? await captured.tools.get('act')!.execute({ steps: [{ ref: '责任操作图标', action: 'press' }] }) as { ok: boolean }
      : (await bridge.act({ steps: [{ ref: '责任操作图标', action: 'press' }] })).result
    expect(result.ok).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(document.querySelector('section')?.getAttribute('data-agent-highlight')).toBe('true')
    fireEvent.click(screen.getByRole('button'))
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('单轨工作面的搜索仍可输入，键盘提交与表单 submit 等价动作被拒绝', async () => {
    const submitted = vi.fn()
    render(<main data-agent-single-track="true"><form onSubmit={event => { event.preventDefault(); submitted() }}>
      <Input type="search" aria-label="搜索检查" /><Button type="submit">发送检查申请</Button>
    </form></main>)
    const search = await bridge.act({ steps: [{ ref: '搜索检查', action: 'setValue', args: ['胸片'] }] })
    expect(search.result.ok).toBe(true)
    expect(screen.getByRole('searchbox')).toHaveProperty('value', '胸片')
    for (const action of ['submit', 'keyDown']) {
      const allowed = await captured.allow!({ component: 'input', ref: '搜索检查', action, args: ['Enter'] }, { signal: new AbortController().signal, targets: [screen.getByRole('searchbox')] })
      expect(allowed).toBe(false)
    }
    expect(submitted).not.toHaveBeenCalled()
    expect(screen.getByRole('button').getAttribute('data-agent-highlight')).toBe('true')
  })

  it('registers WebMCP tools with the shared confirmation gate instead of allow-all', async () => {
    expect(captured.allow).toBeTypeOf('function')
    expect(captured.tools.has('act')).toBe(true)

    const controller = new AbortController()
    const confirmStep: AgentAction = {
      component: 'button',
      ref: '确认提交',
      action: 'press',
      args: [],
      label: '确认提交',
      confirm: '确认高危提交',
    }
    const readStep: AgentAction = {
      component: 'button',
      ref: '查看详情',
      action: 'press',
      args: [],
      label: '查看详情',
    }

    render(<main><Button>查看详情</Button><Button agentResponsibility>确认提交</Button></main>)
    bridge.setConfirmPolicy('deny')
    expect(await captured.allow!(confirmStep, { signal: controller.signal, targets: [screen.getByRole('button', { name: '确认提交' })] })).toBe(false)
    expect(await captured.allow!(readStep, { signal: controller.signal, targets: [screen.getByRole('button', { name: '查看详情' })] })).toBe(true)
  })

  it('blocks high-risk data-agent-confirm actions via WebMCP act in deny mode while allowing non-confirm controls', async () => {
    const onHighRisk = vi.fn()
    const onSafe = vi.fn()
    render(
      <div>
        <Button type="button" onClick={onSafe}>查看详情</Button>
        <Button type="button" data-agent-confirm="确认高危提交" onClick={onHighRisk}>确认高危提交</Button>
      </div>,
    )

    const actTool = captured.tools.get('act')
    expect(actTool).toBeDefined()
    bridge.setConfirmPolicy('deny')

    const safeResult = await actTool!.execute({
      steps: [{ ref: '查看详情', action: 'press' }],
    }) as { ok: boolean }
    expect(safeResult.ok).toBe(true)
    expect(onSafe).toHaveBeenCalledTimes(1)

    const blockedResult = await actTool!.execute({
      steps: [{ ref: '确认高危提交', action: 'press' }],
    }) as { ok: boolean }
    expect(blockedResult.ok).toBe(false)
    expect(onHighRisk).not.toHaveBeenCalled()
  })

  it.each(['interactive', 'allow'] as const)('责任控件在 %s 策略下仍拒绝，高亮后由人亲自激活', async (policy) => {
    const onHighRisk = vi.fn()
    render(<main><Button type="button" data-agent-confirm="确认财务更正" onClick={onHighRisk}>确认财务更正</Button></main>)
    bridge.setConfirmPolicy(policy)
    const result = await captured.tools.get('act')!.execute({
      steps: [{ ref: '确认财务更正', action: 'press' }],
    }) as { ok: boolean }
    expect(result.ok).toBe(false)
    expect(onHighRisk).not.toHaveBeenCalled()
    expect(screen.getByRole('button').getAttribute('data-agent-highlight')).toBe('true')
    expect(bridge.getPendingConfirmations()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button'))
    expect(onHighRisk).toHaveBeenCalledTimes(1)
  })

  it('gates InpatientConfirmation confirm button behind data-agent-confirm via WebMCP while allowing cancel', async () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(
      <InpatientConfirmation
        title="确认财务更正"
        description="核对金额后提交最终财务更正。"
        confirmLabel="提交财务更正"
        locale="zh-CN"
        pending={false}
        disabled={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    )

    const cancelButton = screen.getByRole('button', { name: '取消' })
    const confirmButton = screen.getByRole('button', { name: '提交财务更正' })
    expect(cancelButton.hasAttribute('data-agent-confirm')).toBe(false)
    expect(confirmButton.getAttribute('data-agent-confirm')).toBe('提交财务更正')

    const actTool = captured.tools.get('act')!
    bridge.setConfirmPolicy('deny')

    const denied = await actTool.execute({
      steps: [{ ref: '提交财务更正', action: 'press' }],
    }) as { ok: boolean }
    expect(denied.ok).toBe(false)
    expect(onConfirm).not.toHaveBeenCalled()

    const cancelled = await actTool.execute({
      steps: [{ ref: '取消', action: 'press' }],
    }) as { ok: boolean }
    expect(cancelled.ok).toBe(true)
    expect(onCancel).toHaveBeenCalledTimes(1)

    bridge.setConfirmPolicy('interactive')
    const stillDenied = await actTool.execute({ steps: [{ ref: '提交财务更正', action: 'press' }] }) as { ok: boolean }
    expect(stillDenied.ok).toBe(false)
    expect(bridge.getPendingConfirmations()).toHaveLength(0)
    fireEvent.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('marks InpatientWriteRecovery button with data-agent-confirm only when pending operation is high-risk-write', () => {
    const mutate = vi.fn()
    const makeWrite = (operation: string) => ({
      pending: {
        idempotencyKey: 'key-12345678',
        command: { operation, input: {} },
      },
      storageFailure: null,
      mutation: { isPending: false, error: null, mutate },
    }) as unknown as Parameters<typeof InpatientWriteRecovery>[0]['write']

    const { rerender } = render(<InpatientWriteRecovery locale="zh-CN" write={makeWrite('inpatient.discharge.settle')} />)
    const highRiskRecover = screen.getByRole('button', { name: '恢复原住院操作' })
    expect(highRiskRecover.getAttribute('data-agent-confirm')).toBe('恢复原住院操作')

    rerender(<InpatientWriteRecovery locale="zh-CN" write={makeWrite('inpatient.payment.preview')} />)
    const lowRiskRecover = screen.getByRole('button', { name: '恢复原住院操作' })
    expect(lowRiskRecover.hasAttribute('data-agent-confirm')).toBe(false)

    rerender(<InpatientWriteRecovery locale="zh-CN" write={makeWrite('scenario.advance-time')} />)
    const clockRecover = screen.getByRole('button', { name: '恢复原时间推进' })
    expect(clockRecover.hasAttribute('data-agent-confirm')).toBe(false)
  })

  it('allows opting out of data-agent-confirm on InpatientConfirmation for non-high-risk writes', async () => {
    const onConfirm = vi.fn()
    render(
      <InpatientConfirmation
        agentConfirm={false}
        title="确认新增预留清单"
        description="非高危预留操作不误标高危确认。"
        confirmLabel="确认新增所选预留"
        locale="zh-CN"
        pending={false}
        disabled={false}
        onCancel={() => undefined}
        onConfirm={onConfirm}
      />,
    )

    const confirmButton = screen.getByRole('button', { name: '确认新增所选预留' })
    expect(confirmButton.hasAttribute('data-agent-confirm')).toBe(false)

    const actTool = captured.tools.get('act')!
    bridge.setConfirmPolicy('deny')
    const result = await actTool.execute({
      steps: [{ ref: '确认新增所选预留', action: 'press' }],
    }) as { ok: boolean }
    expect(result.ok).toBe(false)
    expect(onConfirm).not.toHaveBeenCalled()
    fireEvent.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('已中止的动作不激活控件，也不留下可批准的请求', async () => {
    const onSubmit = vi.fn()
    render(<Button agentResponsibility onClick={onSubmit}>提交</Button>)
    const controller = new AbortController()
    controller.abort()
    const allowed = await captured.allow!({ component: 'button', ref: '提交', action: 'press', args: [] }, { signal: controller.signal, targets: [screen.getByRole('button', { name: '提交' })] })
    expect(allowed).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(bridge.getPendingConfirmations()).toEqual([])
  })

  it('enforces B4/B5 form autofill boundaries: blocks single-track surfaces, physical exam fields, and submit controls while keeping non-enrolled forms stageable and undoable', async () => {
    const onSubmit = vi.fn()
    render(
      <main>
        <section data-agent-single-track="true">
          <label htmlFor="st-hpi">单轨现病史</label>
          <Input id="st-hpi" aria-label="单轨现病史" defaultValue="" />
        </section>
        <section>
          <label htmlFor="pe-field">体格检查</label>
          <Input id="pe-field" aria-label="体格检查" defaultValue="" />
          <label htmlFor="non-enrolled-note">未接入辅助备注</label>
          <Input id="non-enrolled-note" aria-label="未接入辅助备注" defaultValue="" />
          <Button type="button" data-agent-confirm="提交保存" onClick={onSubmit}>提交保存</Button>
        </section>
      </main>,
    )

    // 1. 单轨工作面禁止表单代填
    const singleTrackRes = await bridge.stage([
      { ref: '单轨现病史', value: '尝试对单轨工作面执行表单代填' },
    ])
    expect(singleTrackRes.applied).toHaveLength(0)
    expect(singleTrackRes.blockedBoundary).toEqual([
      expect.objectContaining({
        ref: '单轨现病史',
        code: 'FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE',
      }),
    ])
    expect((screen.getByLabelText('单轨现病史') as HTMLInputElement).value).toBe('')

    // 2. 体格检查字段禁止表单代填
    const peRes = await bridge.stage([
      { ref: '体格检查', value: '双肺呼吸音清' },
    ])
    expect(peRes.applied).toHaveLength(0)
    expect(peRes.blockedBoundary).toEqual([
      expect.objectContaining({
        ref: '体格检查',
        code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
      }),
    ])
    expect((screen.getByLabelText('体格检查') as HTMLInputElement).value).toBe('')

    // 3. 提交按钮禁止被表单代填触发
    const submitRes = await bridge.stage([
      { ref: '提交保存', value: true },
    ])
    expect(submitRes.applied).toHaveLength(0)
    expect(submitRes.blockedBoundary).toEqual([
      expect.objectContaining({
        ref: '提交保存',
        code: 'FORM_AUTOFILL_SUBMIT_CONTROL_FORBIDDEN',
      }),
    ])
    expect(onSubmit).not.toHaveBeenCalled()

    // 4. 未接入单轨的工作面保留浏览器内表单代填与撤销助手编辑（绝不触发提交）
    const allowedRes = await bridge.stage([
      { ref: '未接入辅助备注', value: '仅浏览器暂存草稿' },
    ])
    expect(allowedRes.blockedBoundary).toBeUndefined()
    expect(allowedRes.applied).toHaveLength(1)
    expect((screen.getByLabelText('未接入辅助备注') as HTMLInputElement).value).toBe('仅浏览器暂存草稿')
    expect(onSubmit).not.toHaveBeenCalled()

    await bridge.undoAgent()
    expect((screen.getByLabelText('未接入辅助备注') as HTMLInputElement).value).toBe('')
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

function typeHumanSteps(el: HTMLInputElement | HTMLTextAreaElement, steps: readonly string[]): void {
  for (const nextValue of steps) {
    withSource('keyboard', () => {
      fireEvent.input(el, { target: { value: nextValue } })
      fireEvent.change(el, { target: { value: nextValue } })
    })
  }
}

function ControlledConsultationAndRecordForm() {
  const [question, setQuestion] = useState('')
  const [chiefComplaint, setChiefComplaint] = useState('')
  const [hpi, setHpi] = useState('')
  const [urgentFlag, setUrgentFlag] = useState(true)

  return (
    <main>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          setQuestion('')
        }}
      >
        <Field>
          <FieldLabel htmlFor="test-ask-patient">向患者提问</FieldLabel>
          <Textarea
            id="test-ask-patient"
            onChange={(event) => setQuestion(event.target.value)}
            value={question}
          />
        </Field>
        <Button type="submit">发送问诊</Button>
      </form>
      <Field>
        <FieldLabel htmlFor="test-chief-complaint">主诉</FieldLabel>
        <Input
          id="test-chief-complaint"
          onChange={(event) => setChiefComplaint(event.target.value)}
          value={chiefComplaint}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="test-hpi">现病史</FieldLabel>
        <Textarea
          id="test-hpi"
          onChange={(event) => setHpi(event.target.value)}
          value={hpi}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="test-urgent-flag">高危标记</FieldLabel>
        <Checkbox
          checked={urgentFlag}
          id="test-urgent-flag"
          onCheckedChange={setUrgentFlag}
        />
      </Field>
    </main>
  )
}

describe('clinmeshUiAgentBridge scope isolation & human edit hygiene', () => {
  beforeEach(() => {
    useActiveEncounterStore.getState().clearActiveEncounter()
    clinmeshUiAgentBridge.clearHumanEdits()
    clinmeshUiAgentBridge.history.clear()
  })

  afterEach(() => {
    cleanup()
    useActiveEncounterStore.getState().clearActiveEncounter()
    clinmeshUiAgentBridge.clearHumanEdits()
    clinmeshUiAgentBridge.history.clear()
  })

  it('resetScope clears human edits, recent changes, and agent undo history', async () => {
    render(<ControlledConsultationAndRecordForm />)

    const chiefInput = screen.getByLabelText<HTMLInputElement>('主诉')
    typeHumanSteps(chiefInput, ['胸闷 6 小时'])
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('主诉')

    const staged = await clinmeshUiAgentBridge.stage([
      { ref: '现病史', value: '助手预填现病史' },
    ])
    expect(staged.applied.length).toBeGreaterThan(0)
    expect(screen.getByLabelText<HTMLTextAreaElement>('现病史').value).toBe('助手预填现病史')
    expect(clinmeshUiAgentBridge.history.entries().length).toBeGreaterThan(0)

    clinmeshUiAgentBridge.resetScope()

    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toEqual([])
    expect(clinmeshUiAgentBridge.drainHumanChanges()).toEqual([])
    expect(clinmeshUiAgentBridge.history.entries()).toEqual([])

    // After scope reset, undoAgent must not touch controls from the cleared scope.
    await clinmeshUiAgentBridge.undoAgent()
    expect(screen.getByLabelText<HTMLTextAreaElement>('现病史').value).toBe('助手预填现病史')
  })

  it('coalesces multi-keystroke typing into a single latest entry per control instead of flooding IME fragments', () => {
    render(<ControlledConsultationAndRecordForm />)

    const chiefInput = screen.getByLabelText<HTMLInputElement>('主诉')
    typeHumanSteps(chiefInput, [
      'x',
      'xi',
      'xin',
      "xin'dian'tu",
      '心电图',
      '心电图我看了',
      '心电图我看了，没有问题',
    ])

    const changes = clinmeshUiAgentBridge.drainHumanChanges()
    const chiefChanges = changes.filter(c => c.label === '主诉' && c.key === 'value')
    expect(chiefChanges).toHaveLength(1)
    expect(chiefChanges[0]?.value).toBe('心电图我看了，没有问题')
  })

  it('drops cleared transient inputs after submit while preserving non-empty manual record edits', async () => {
    render(<ControlledConsultationAndRecordForm />)

    const askBox = screen.getByLabelText<HTMLTextAreaElement>('向患者提问')
    const chiefInput = screen.getByLabelText<HTMLInputElement>('主诉')

    typeHumanSteps(askBox, ['x', '心电图', '心电图我看了，没有问题'])
    typeHumanSteps(chiefInput, ['手改主诉：活动后胸闷'])

    // Submit the consultation question so React clears the controlled textarea back to "".
    fireEvent.click(screen.getByRole('button', { name: '发送问诊' }))
    expect(askBox.value).toBe('')

    const labels = clinmeshUiAgentBridge.getHumanEditedLabels()
    expect(labels).not.toContain('向患者提问')
    expect(labels).toContain('主诉')

    const changes = clinmeshUiAgentBridge.drainHumanChanges()
    expect(changes.some(c => c.label === '向患者提问')).toBe(false)
    expect(changes.some(c => c.label === '主诉' && c.value === '手改主诉：活动后胸闷')).toBe(true)

    // Non-empty manual edit in 主诉 remains protected against BOTH stage() and act().
    const staged = await clinmeshUiAgentBridge.stage(
      [
        { ref: '主诉', value: '助手尝试覆写主诉' },
        { ref: '现病史', value: '助手预填现病史' },
      ],
      { protectHumanEdits: true },
    )
    expect(staged.skippedHumanEdited.some(item => item.label === '主诉')).toBe(true)
    expect(chiefInput.value).toBe('手改主诉：活动后胸闷')
    expect(screen.getByLabelText<HTMLTextAreaElement>('现病史').value).toBe('助手预填现病史')

    const acted = await clinmeshUiAgentBridge.act(
      { steps: [{ ref: '主诉', action: 'setValue', args: ['act尝试覆写主诉'] }] },
      { protectHumanEdits: true },
    )
    expect(acted.blockedHumanEdits.some(item => item.label === '主诉')).toBe(true)
    expect(chiefInput.value).toBe('手改主诉：活动后胸闷')
  })

  it('automatically resets bridge state when active encounter switches or clears, while keeping edits on same encounter refresh', () => {
    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
      patientName: '陈志远',
    })

    render(<ControlledConsultationAndRecordForm />)

    const askBox = screen.getByLabelText<HTMLTextAreaElement>('向患者提问')
    typeHumanSteps(askBox, ['心电图我看了，没有问题'])
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('向患者提问')

    // Refreshing metadata on the SAME encounter must NOT clear manual edits.
    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
      patientName: '陈志远（复核）',
    })
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('向患者提问')

    // Switching to another patient MUST isolate and clear prior patient edits.
    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-2',
      caseId: 'case-2',
      patientId: 'pat-2',
      patientName: '王淑芬',
    })
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toEqual([])
    expect(clinmeshUiAgentBridge.drainHumanChanges()).toEqual([])

    // Typing again and then clearing active encounter (e.g. demo reset) MUST also clear bridge state.
    typeHumanSteps(screen.getByLabelText<HTMLInputElement>('主诉'), ['上一轮残留输入'])
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('主诉')

    useActiveEncounterStore.getState().clearActiveEncounter()
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toEqual([])
    expect(clinmeshUiAgentBridge.drainHumanChanges()).toEqual([])

    // No-op clearActiveEncounter() when already empty must NOT wipe unrelated workspace edits.
    typeHumanSteps(screen.getByLabelText<HTMLInputElement>('主诉'), ['非接诊页面输入'])
    useActiveEncounterStore.getState().clearActiveEncounter()
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('主诉')
  })

  it('clears human edit tracking on programmatic form reset and beyond the 100-component snapshot cap', async () => {
    function DenseAndResettableForm() {
      const [overflowMsg, setOverflowMsg] = useState('')
      return (
        <main>
          <form data-testid="resettable-form">
            <Field>
              <FieldLabel htmlFor="resettable-note">可重置备注</FieldLabel>
              <Input defaultValue="" id="resettable-note" />
            </Field>
          </form>
          {Array.from({ length: 105 }, (_, idx) => (
            <Button key={idx} type="button">{`占位按钮-${idx}`}</Button>
          ))}
          <form
            onSubmit={(event) => {
              event.preventDefault()
              setOverflowMsg('')
            }}
          >
            <Field>
              <FieldLabel htmlFor="overflow-ask">超百项提问框</FieldLabel>
              <Textarea
                id="overflow-ask"
                onChange={(event) => setOverflowMsg(event.target.value)}
                value={overflowMsg}
              />
            </Field>
            <Button type="submit">发送超百项提问</Button>
          </form>
        </main>
      )
    }

    render(<DenseAndResettableForm />)

    // 1. Imperative form.reset() triggers programmatic empty value change.
    const noteInput = screen.getByLabelText<HTMLInputElement>('可重置备注')
    typeHumanSteps(noteInput, ['临时备注'])
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('可重置备注')

    const form = screen.getByTestId<HTMLFormElement>('resettable-form')
    form.reset()
    await waitFor(() => {
      expect(clinmeshUiAgentBridge.getHumanEditedLabels()).not.toContain('可重置备注')
    })
    expect(clinmeshUiAgentBridge.drainHumanChanges().some(c => c.label === '可重置备注')).toBe(false)

    // 2. Control beyond the 100-item agent.snapshot() cap still clears via elementOf(ref).
    const overflowAsk = screen.getByLabelText<HTMLTextAreaElement>('超百项提问框')
    typeHumanSteps(overflowAsk, ['超百项心电图对话'])
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('超百项提问框')

    fireEvent.click(screen.getByRole('button', { name: '发送超百项提问' }))
    expect(overflowAsk.value).toBe('')
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).not.toContain('超百项提问框')
    expect(clinmeshUiAgentBridge.drainHumanChanges().some(c => c.label === '超百项提问框')).toBe(false)
  })

  it('releases lock when a user manually clears a text field to empty, while keeping boolean checkbox unchecks tracked', () => {
    render(<ControlledConsultationAndRecordForm />)

    const chiefInput = screen.getByLabelText<HTMLInputElement>('主诉')
    typeHumanSteps(chiefInput, ['暂时输入', ''])

    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).not.toContain('主诉')
    expect(clinmeshUiAgentBridge.drainHumanChanges().some(c => c.label === '主诉')).toBe(false)

    // Unchecking a boolean checkbox (checked: false) is an intentional human edit, NOT an empty value.
    const urgentCheckbox = screen.getByRole('checkbox', { name: '高危标记' })
    withSource('mouse', () => {
      fireEvent.click(urgentCheckbox)
    })
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('高危标记')
    const checkboxChanges = clinmeshUiAgentBridge.drainHumanChanges().filter(c => c.label === '高危标记')
    expect(checkboxChanges).toHaveLength(1)
    expect(checkboxChanges[0]?.value).toBe(false)
  })

  it('D1 如实返回 stage unmatchedRefs、act 全拦截/空步骤失败与 undoAgent 零/成功/部分/全部失败结果', async () => {
    render(<ControlledConsultationAndRecordForm />)

    // 1. stage 未匹配字段如实报告 unmatchedRefs 且 applied 为空
    const unmatched = await clinmeshUiAgentBridge.stage([{ ref: '不存在的控件', value: 'x' }])
    expect(unmatched.applied).toHaveLength(0)
    expect(unmatched.unmatchedRefs).toEqual(['不存在的控件'])

    // 2. act 空步骤返回 ok=false
    const emptyAct = await clinmeshUiAgentBridge.act({ steps: [] })
    expect(emptyAct.result.ok).toBe(false)
    expect(emptyAct.result.error?.message).toContain('未提供可执行的界面操作步骤')

    // 3. act 全部被人工编辑拦截返回 ok=false
    const chiefInput = screen.getByLabelText<HTMLInputElement>('主诉')
    typeHumanSteps(chiefInput, ['医生手改主诉'])
    const blockedAct = await clinmeshUiAgentBridge.act(
      { steps: [{ ref: '主诉', action: 'setValue', args: ['尝试覆写'] }] },
      { protectHumanEdits: true },
    )
    expect(blockedAct.result.ok).toBe(false)
    expect(blockedAct.blockedHumanEdits).toHaveLength(1)
    expect(chiefInput.value).toBe('医生手改主诉')

    // 4. undoAgent：无可撤销记录 -> ok=true, undone=false, reason='no-agent-edits'
    const zeroUndo = await clinmeshUiAgentBridge.undoAgent()
    expect(zeroUndo).toMatchObject({
      ok: true,
      undone: false,
      undoneCount: 0,
      remainingCount: 0,
      reason: 'no-agent-edits',
    })

    // 5. undoAgent：正常撤销成功
    const staged = await clinmeshUiAgentBridge.stage([{ ref: '现病史', value: '助手填写现病史' }])
    expect(staged.applied).toHaveLength(1)
    const okUndo = await clinmeshUiAgentBridge.undoAgent()
    expect(okUndo).toMatchObject({
      ok: true,
      undone: true,
      partial: false,
      remainingCount: 0,
      failed: [],
    })
    expect(okUndo.undoneCount).toBeGreaterThanOrEqual(1)

    // 6. undoAgent：部分失败与全部失败如实反映 remainingCount / failed / reason
    const entriesSpy = vi.spyOn(clinmeshUiAgentBridge.history, 'entries')
    const undoSpy = vi.spyOn(clinmeshUiAgentBridge.history, 'undoSource')
    const fakeAgentEntries = [
      { id: 'e1', ref: 'r1', label: 'A', key: 'value', value: '1', previous: '', source: 'agent', reason: 'set' },
      { id: 'e2', ref: 'r2', label: 'B', key: 'value', value: '2', previous: '', source: 'agent', reason: 'set' },
    ]
    entriesSpy
      .mockReturnValueOnce(fakeAgentEntries)
      .mockReturnValueOnce([fakeAgentEntries[1]!])
    undoSpy.mockResolvedValueOnce([{ ref: 'r2', key: 'value', value: '2' }])
    const partialUndo = await clinmeshUiAgentBridge.undoAgent()
    expect(partialUndo).toMatchObject({
      ok: false,
      undone: false,
      partial: true,
      undoneCount: 1,
      remainingCount: 1,
      reason: 'partial-failure',
    })

    entriesSpy
      .mockReturnValueOnce([fakeAgentEntries[1]!])
      .mockReturnValueOnce([fakeAgentEntries[1]!])
    undoSpy.mockResolvedValueOnce([{ ref: 'r2', key: 'value', value: '2' }])
    const totalUndo = await clinmeshUiAgentBridge.undoAgent()
    expect(totalUndo).toMatchObject({
      ok: false,
      undone: false,
      partial: false,
      undoneCount: 0,
      remainingCount: 1,
      reason: 'total-failure',
    })
    entriesSpy.mockRestore()
    undoSpy.mockRestore()
  })
})
