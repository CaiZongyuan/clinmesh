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

  it('renders patient BodyAtlas with front/back views, 9-region abdomen, radiation sites, and unclear/other with pure JSX SVG', () => {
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
    expect(container.querySelector('style')).toBeNull()
    expect(container.innerHTML).not.toContain('data:image/svg+xml')

    // Primary region selection
    const chestHotspot = container.querySelector('[data-body-region="chest-center"]')!
    fireEvent.click(chestHotspot)

    // Switch to 腹部九分法 view and verify 9-region hotspots exist
    fireEvent.click(getByRole('button', { name: '腹部九分法' }))
    expect(container.querySelector('[data-body-region="abd-ruq"]')).not.toBeNull()
    expect(container.querySelector('[data-body-region="abd-epigastric"]')).not.toBeNull()
    expect(container.querySelector('[data-body-region="abd-luq"]')).not.toBeNull()
    expect(container.querySelector('[data-body-region="abd-umbilical"]')).not.toBeNull()
    expect(container.querySelector('[data-body-region="abd-rlq"]')).not.toBeNull()
    expect(container.querySelector('[data-body-region="abd-llq"]')).not.toBeNull()

    // Switch to 背面 view and mark a radiation site
    fireEvent.click(getByRole('button', { name: '背面' }))
    fireEvent.click(getByRole('button', { name: '标注放射部位' }))
    const backHotspot = container.querySelector('[data-body-region="back-interscapular"]')!
    fireEvent.click(backHotspot)

    fireEvent.click(getByRole('button', { name: '确认所选部位' }))

    expect(received).toEqual([
      {
        kind: 'body-regions',
        regionIds: ['chest-center'],
        labels: ['胸骨后 / 胸口正中'],
        radiationRegionIds: ['back-interscapular'],
        radiationLabels: ['肩胛间 / 上背'],
      },
    ])

    // Unclear / other location option submits cleanly
    fireEvent.click(getByRole('button', { name: '说不清 / 其他位置' }))
    fireEvent.click(getByRole('button', { name: '确认所选部位' }))
    expect(received[1]).toEqual({
      kind: 'body-regions',
      regionIds: ['unclear-or-other'],
      labels: ['说不清 / 其他位置'],
      unclear: true,
    })
  })

  it('requires explicit interaction on ScaleSlider before allowing confirmation', () => {
    const received: PrevisitIntakeAction[] = []
    const program = [
      'root = Col([slider])',
      'slider = ScaleSlider("发作时最难受有几分？", 0, 10, "分", "0分无不适", "10分最严重")',
    ].join('\n')

    const { container, getByRole } = render(
      <PatientOpenUiRenderer
        onIntakeAction={action => received.push(action)}
        program={program}
      />,
    )

    const confirmBtn = getByRole('button', { name: /确认/ })
    expect(confirmBtn.hasAttribute('disabled')).toBe(true)
    expect(container.textContent).toContain('未选择')

    const range = container.querySelector('input[type="range"]')!
    fireEvent.change(range, { target: { value: '6' } })
    expect(confirmBtn.hasAttribute('disabled')).toBe(false)
    fireEvent.click(confirmBtn)
    expect(received).toEqual([{ kind: 'scale', value: 6, unit: '分' }])
  })

  it('dispatches ChoiceCards (with exclusive reset), TimelinePills, and ConfirmCard via PrevisitIntakeActionContext', () => {
    const received: PrevisitIntakeAction[] = []
    const program = [
      'root = Col([choices, timeline, confirm])',
      'choices = ChoiceCards("有哪些伴随情况？", [{id: "sweat", label: "出冷汗"}, {id: "nausea", label: "恶心"}, {id: "none", label: "以上都没有"}], true)',
      'timeline = TimelinePills("大约持续了多久？", [{id: "brief", label: "几分钟"}, {id: "hours", label: "几小时"}])',
      'confirm = ConfirmCard("核对预问诊", "近三周活动时胸闷，休息缓解。")',
    ].join('\n')

    const { getByRole } = render(
      <PatientOpenUiRenderer
        onIntakeAction={action => received.push(action)}
        program={program}
      />,
    )

    fireEvent.click(getByRole('button', { name: '出冷汗' }))
    fireEvent.click(getByRole('button', { name: '恶心' }))
    fireEvent.click(getByRole('button', { name: '以上都没有' }))
    fireEvent.click(getByRole('button', { name: '确认选择' }))
    fireEvent.click(getByRole('button', { name: '几分钟' }))
    fireEvent.click(getByRole('button', { name: '修改补充' }))
    fireEvent.click(getByRole('button', { name: '确认交给医生' }))

    expect(received).toEqual([
      { kind: 'choice', optionIds: ['none'], labels: ['以上都没有'] },
      { kind: 'timeline', optionId: 'brief', label: '几分钟' },
      { kind: 'edit' },
      { kind: 'confirm' },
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
