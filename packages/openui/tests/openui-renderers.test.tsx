import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenUiWidgetRenderer } from '../src/clinical/openui-renderer.tsx'
import type { PrevisitIntakeAction } from '../src/patient/intake-context.ts'
import { PatientOpenUiRenderer } from '../src/patient/patient-renderer.tsx'

afterEach(() => {
  cleanup()
})

describe('@clinmesh/openui renderers', () => {
  it('renders clinical EvidenceCard with clinical reference default instead of exploratory-research', () => {
    const program = [
      'root = Col([ev])',
      'ev = EvidenceCard("稳定性心绞痛评估", "中国冠心病诊治指南", "典型劳力性胸闷建议评估冠脉解剖", "cn-guideline")',
    ].join('\n')

    const { container } = render(
      <OpenUiWidgetRenderer
        callId="call-1"
        isStreaming={false}
        program={program}
        sessionId="sess-1"
        sources={[]}
        title="循证参考"
        zh
      />,
    )

    expect(container.textContent).toContain('稳定性心绞痛评估')
    expect(container.textContent).not.toContain('探索性科研层')
  })

  it('renders patient BodyAtlas as pure JSX SVG and dispatches controlled regions via PrevisitIntakeActionContext', () => {
    const received: PrevisitIntakeAction[] = []
    const program = [
      'root = Col([atlas])',
      'atlas = BodyAtlas("请点选最不舒服的位置", true)',
    ].join('\n')

    const { container, getByRole } = render(
      <PatientOpenUiRenderer
        onIntakeAction={action => received.push(action)}
        program={program}
      />,
    )

    expect(container.querySelector('svg')).not.toBeNull()
    const chestHotspot = container.querySelector('[data-body-region="chest-center"]')!
    const armHotspot = container.querySelector('[data-body-region="left-arm-shoulder"]')!
    fireEvent.click(chestHotspot)
    fireEvent.click(armHotspot)
    fireEvent.click(getByRole('button', { name: '确认所选部位' }))

    expect(received).toEqual([
      {
        kind: 'body-regions',
        regionIds: ['chest-center', 'left-arm-shoulder'],
        labels: ['胸骨后 / 胸口正中', '左肩 / 左臂内侧'],
      },
    ])
  })

  it('fails closed in PatientOpenUiRenderer when staff-only Chart or NavButton is passed', () => {
    const onIntakeAction = vi.fn()
    const { container } = render(
      <PatientOpenUiRenderer
        fallbackText="请直接用文字回复"
        onIntakeAction={onIntakeAction}
        program={'root = Col([n])\nn = NavButton("工作台", "/consultation")'}
      />,
    )
    expect(container.querySelector('[data-cm-openui-patient-state="guard-rejected"]')).not.toBeNull()
    expect(container.textContent).toContain('请直接用文字回复')
    expect(onIntakeAction).not.toHaveBeenCalled()
  })
})
