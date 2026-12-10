// @vitest-environment jsdom

import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { withSource } from '@clinmesh/ui/lib/ui-sdk-bridge'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AgentAction } from '@ui-sdk/react/agent'
import { useState } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { InpatientConfirmation } from './inpatient-confirmation.tsx'
import { InpatientWriteRecovery } from './inpatient-write-recovery.tsx'

type RegisterToolsAllow = (step: AgentAction, options: { signal: AbortSignal }) => boolean | Promise<boolean>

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

    bridge.setConfirmPolicy('deny')
    expect(await captured.allow!(confirmStep, { signal: controller.signal })).toBe(false)
    expect(await captured.allow!(readStep, { signal: controller.signal })).toBe(true)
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

  it('prompts once in interactive mode for WebMCP act without double-confirming or double-logging', async () => {
    const onHighRisk = vi.fn()
    render(
      <Button type="button" data-agent-confirm="确认住院高危操作" onClick={onHighRisk}>确认住院高危操作</Button>,
    )

    const actTool = captured.tools.get('act')!
    bridge.setConfirmPolicy('interactive')

    // First attempt: human denies
    const logBeforeDeny = bridge.getConfirmLog().length
    const deniedPromise = actTool.execute({
      steps: [{ ref: '确认住院高危操作', action: 'press' }],
    }) as Promise<{ ok: boolean }>
    await waitFor(() => expect(bridge.getPendingConfirmations()).toHaveLength(1))
    const denyId = bridge.getPendingConfirmations()[0]!.id
    expect(bridge.resolveConfirmation(denyId, false)).toBe(true)
    const deniedResult = await deniedPromise
    expect(deniedResult.ok).toBe(false)
    expect(onHighRisk).not.toHaveBeenCalled()
    expect(bridge.getConfirmLog()).toHaveLength(logBeforeDeny + 1)

    // Second attempt: human approves — must execute once and log once without queuing a duplicate prompt
    const logBeforeApprove = bridge.getConfirmLog().length
    const approvedPromise = actTool.execute({
      steps: [{ ref: '确认住院高危操作', action: 'press' }],
    }) as Promise<{ ok: boolean }>
    await waitFor(() => expect(bridge.getPendingConfirmations()).toHaveLength(1))
    const approveId = bridge.getPendingConfirmations()[0]!.id
    expect(bridge.resolveConfirmation(approveId, true)).toBe(true)
    const approvedResult = await approvedPromise
    expect(approvedResult.ok).toBe(true)
    expect(onHighRisk).toHaveBeenCalledTimes(1)
    expect(bridge.getPendingConfirmations()).toHaveLength(0)
    expect(bridge.getConfirmLog()).toHaveLength(logBeforeApprove + 1)
  })

  it('logs a single confirmation entry in allow mode via WebMCP act', async () => {
    const onHighRisk = vi.fn()
    render(
      <Button type="button" data-agent-confirm="确认财务更正" onClick={onHighRisk}>确认财务更正</Button>,
    )

    const actTool = captured.tools.get('act')!
    bridge.setConfirmPolicy('allow')
    const logBefore = bridge.getConfirmLog().length

    const result = await actTool.execute({
      steps: [{ ref: '确认财务更正', action: 'press' }],
    }) as { ok: boolean }

    expect(result.ok).toBe(true)
    expect(onHighRisk).toHaveBeenCalledTimes(1)
    expect(bridge.getConfirmLog()).toHaveLength(logBefore + 1)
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
    const approvePromise = actTool.execute({
      steps: [{ ref: '提交财务更正', action: 'press' }],
    }) as Promise<{ ok: boolean }>
    await waitFor(() => expect(bridge.getPendingConfirmations()).toHaveLength(1))
    expect(bridge.getPendingConfirmations()[0]!.confirm).toBe('提交财务更正')
    bridge.resolveConfirmation(bridge.getPendingConfirmations()[0]!.id, true)
    const approved = await approvePromise
    expect(approved.ok).toBe(true)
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
    expect(result.ok).toBe(true)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('does not log denial or report needsClinicianConfirm when interactive confirmation aborts, and invalidates approval cache on policy switch or abort', async () => {
    const onHighRisk = vi.fn()
    render(
      <Button type="button" data-agent-confirm="确认住院高危操作" onClick={onHighRisk}>确认住院高危操作</Button>,
    )

    // 1. Mid-flight abort in interactive mode must clean up pending state without writing confirmLog
    bridge.setConfirmPolicy('interactive')
    const logBeforeAbort = bridge.getConfirmLog().length
    const abortController = new AbortController()
    const step: AgentAction = {
      component: 'button',
      ref: '确认住院高危操作',
      action: 'press',
      args: [],
      label: '确认住院高危操作',
      confirm: '确认住院高危操作',
    }
    const pendingDecision = captured.allow!(step, { signal: abortController.signal })
    expect(bridge.getPendingConfirmations()).toHaveLength(1)
    abortController.abort()
    expect(await pendingDecision).toBe(false)
    expect(bridge.getPendingConfirmations()).toHaveLength(0)
    expect(bridge.getConfirmLog()).toHaveLength(logBeforeAbort)

    // 2. Mid-flight abort through bridge.act must not misreport needsClinicianConfirm
    const actAbort = new AbortController()
    const logBeforeActAbort = bridge.getConfirmLog().length
    const actPromise = bridge.act(
      { steps: [{ ref: '确认住院高危操作', action: 'press' }] },
      { signal: actAbort.signal },
    )
    await waitFor(() => expect(bridge.getPendingConfirmations()).toHaveLength(1))
    actAbort.abort()
    const actOutcome = await actPromise.catch((error: unknown) => ({ error }))
    expect(bridge.getPendingConfirmations()).toHaveLength(0)
    expect(bridge.getConfirmLog()).toHaveLength(logBeforeActAbort)
    expect(onHighRisk).not.toHaveBeenCalled()
    if (!('error' in actOutcome)) {
      expect(actOutcome.needsClinicianConfirm).toBeUndefined()
    }

    // 3. Cached approval must still respect an already-aborted signal and clear on setConfirmPolicy
    const cachedStep: AgentAction = {
      component: 'button',
      ref: '确认高危提交',
      action: 'press',
      args: [],
      label: '确认高危提交',
      confirm: '确认高危提交',
    }
    bridge.setConfirmPolicy('allow')
    expect(await captured.allow!(cachedStep, { signal: new AbortController().signal })).toBe(true)

    const preAborted = new AbortController()
    preAborted.abort()
    expect(await captured.allow!(cachedStep, { signal: preAborted.signal })).toBe(false)

    bridge.setConfirmPolicy('deny')
    expect(await captured.allow!(cachedStep, { signal: new AbortController().signal })).toBe(false)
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
})
