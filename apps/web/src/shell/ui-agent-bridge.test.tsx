// @vitest-environment jsdom

import { Button } from '@clinmesh/ui/components/button'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { AgentAction } from '@ui-sdk/react/agent'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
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
})
