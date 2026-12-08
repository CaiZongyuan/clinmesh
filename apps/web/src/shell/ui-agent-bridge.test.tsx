// @vitest-environment jsdom

import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { withSource } from '@clinmesh/ui/lib/ui-sdk-bridge'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useActiveEncounterStore } from './active-encounter-context.tsx'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'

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
