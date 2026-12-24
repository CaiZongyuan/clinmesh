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

  it('三视角解剖图谱支持键盘操作、默认视角参数与腹部九分法细分，只发送患者选中的部位文字', () => {
    const received: PrevisitIntakeAction[] = []
    const { getByRole, getByLabelText, queryByText, unmount } = render(
      <PatientOpenUiRenderer onIntakeAction={action => received.push(action)}
        program={'root = Col([a])\na = BodyAtlas("点选位置")'} />,
    )
    expect(getByLabelText('人体正面示意').tagName).toBe('svg')
    expect(getByRole('tab', { name: '全身正面' }).getAttribute('aria-selected')).toBe('true')
    expect(getByRole('tab', { name: '全身背面' })).toBeTruthy()
    expect(getByRole('tab', { name: '腹部九分法' })).toBeTruthy()
    expect(queryByText('细分腹部九分法')).toBeNull()
    const zone = getByRole('button', { name: '上腹部（胃/肝胆）热区' })
    fireEvent.keyDown(zone, { key: 'Enter' })
    expect(zone.getAttribute('aria-pressed')).toBe('true')
    expect(queryByText('细分腹部九分法')).not.toBeNull()
    expect(received).toEqual([])
    fireEvent.click(getByRole('button', { name: '发送' }))
    expect(received).toEqual([{ kind: 'message', text: '上腹部（胃/肝胆）' }])
    unmount()

    const backReceived: PrevisitIntakeAction[] = []
    const backScreen = render(
      <PatientOpenUiRenderer onIntakeAction={action => backReceived.push(action)}
        program={'root = Col([a])\na = BodyAtlas("请选背部位置", "back")'} />,
    )
    expect(backScreen.getByLabelText('人体背面示意').tagName).toBe('svg')
    expect(backScreen.getByRole('tab', { name: '全身背面' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(backScreen.getByRole('tab', { name: '腹部九分法' }))
    expect(backScreen.getByLabelText('腹部九分法示意').tagName).toBe('svg')
    fireEvent.click(backScreen.getByRole('button', { name: '右下腹（阑尾区）' }))
    fireEvent.click(backScreen.getByRole('button', { name: '发送' }))
    expect(backReceived).toEqual([{ kind: 'message', text: '右下腹' }])
  })

  it('仅保留核对组件的修改与确认动作', () => {
    const received: PrevisitIntakeAction[] = []
    const program = [
      'root = Col([confirm])',
      'confirm = ConfirmCard("核对预问诊", "近三周活动时胸闷，休息缓解。")',
    ].join('\n')

    const { getByRole } = render(
      <PatientOpenUiRenderer
        onIntakeAction={action => received.push(action)}
        program={program}
      />,
    )

    fireEvent.click(getByRole('button', { name: '修改补充' }))
    fireEvent.click(getByRole('button', { name: '确认交给医生' }))

    expect(received).toEqual([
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
