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

  it('全部受控患者交互控件经 PatientOpenUiRenderer 正常渲染与分发动作', () => {
    const received: PrevisitIntakeAction[] = []
    const onAction = (action: PrevisitIntakeAction) => received.push(action)

    // ChoiceCards 单选无框快捷胶囊
    const single = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([c])\nc = ChoiceCards("起病方式", [{"id":"a","label":"突然出现"},{"id":"b","label":"说不清","role":"unknown"}], false)'}
      />,
    )
    expect(single.container.querySelector('[data-cm-openui-node="ChoiceCards"]')?.className).toContain('cm-openui-quick-replies-slot')
    fireEvent.click(single.getByRole('button', { name: '突然出现' }))
    single.unmount()

    // ChoiceCards 单选即使带 description 也统一走无框快捷胶囊，不展开多行长条卡片
    const described = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([c])\nc = ChoiceCards("症状性质", [{"id":"a","label":"压榨感","description":"像被东西压住"},{"id":"u","label":"说不清","role":"unknown"}], false)'}
      />,
    )
    expect(described.container.querySelector('[data-cm-openui-node="ChoiceCards"]')?.className).toContain('cm-openui-quick-replies-slot')
    expect(described.container.querySelector('.cm-openui-card')).toBeNull()
    expect(described.container.querySelector('.cm-openui-quick-tile')).toBeNull()
    expect(described.container.textContent).not.toContain('像被东西压住')
    fireEvent.click(described.getByRole('button', { name: '压榨感' }))
    described.unmount()

    // ChoiceCards 多选无框胶囊与互斥（未选时不显示确认，点选后末尾出现「确认」胶囊）
    const multi = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([c])\nc = ChoiceCards("伴随症状", [{"id":"a","label":"气短","description":"喘不上气"},{"id":"b","label":"冷汗"},{"id":"n","label":"以上都没有","exclusive":true,"role":"deny"}], true)'}
      />,
    )
    expect(multi.container.querySelector('[data-cm-openui-node="ChoiceCards"]')?.className).toContain('cm-openui-quick-replies-slot')
    expect(multi.container.querySelector('.cm-openui-card')).toBeNull()
    expect(multi.queryByRole('button', { name: '确认' })).toBeNull()
    expect(multi.container.textContent).not.toContain('可多选')
    fireEvent.click(multi.getByRole('button', { name: '气短' }))
    expect(multi.getByRole('button', { name: '确认' })).toBeTruthy()
    fireEvent.click(multi.getByRole('button', { name: '以上都没有' }))
    expect(multi.getByRole('button', { name: '气短' }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(multi.getByRole('button', { name: '确认' }))
    multi.unmount()

    // TimelinePills 无框胶囊，按需展开日期选择
    const tl = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([t])\nt = TimelinePills("起病时间", [{"id":"d1","label":"今天"},{"id":"d3","label":"三天前"},{"id":"u","label":"说不清"}], true)'}
      />,
    )
    expect(tl.container.querySelector('[data-cm-openui-node="TimelinePills"]')?.className).toContain('cm-openui-quick-replies-slot')
    expect(tl.container.querySelector('.cm-openui-card')).toBeNull()
    expect(tl.getByRole('button', { name: '说不清' }).className).toContain('is-deny')
    expect(tl.queryByLabelText('具体日期')).toBeNull()
    fireEvent.click(tl.getByRole('button', { name: '选具体日期' }))
    fireEvent.change(tl.getByLabelText('具体日期'), { target: { value: '2026-12-20' } })
    fireEvent.click(tl.getByRole('button', { name: '发送日期' }))
    tl.unmount()

    // ScaleSlider
    const sc = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([s])\ns = ScaleSlider("疼痛评分", 0, 10, {"step":1,"unit":"分","scaleType":"pain","ticks":[{"value":0,"label":"无痛"},{"value":10,"label":"剧痛"}]})'}
      />,
    )
    fireEvent.change(sc.getByRole('slider', { name: '疼痛评分' }), { target: { value: '8' } })
    fireEvent.click(sc.getByRole('button', { name: '确认发送' }))
    sc.unmount()

    // NumberInputCard
    const num = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([n])\nn = NumberInputCard("实测体温", "℃", {"min":35,"max":42,"step":0.1})'}
      />,
    )
    fireEvent.change(num.getByRole('spinbutton', { name: '实测体温' }), { target: { value: '38.2' } })
    fireEvent.click(num.getByRole('button', { name: '确认发送' }))
    num.unmount()

    // MedicationCheckCard
    const med = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([m])\nm = MedicationCheckCard("用药核对", "请核实", [{"id":"rx-1","title":"氨氯地平"}])'}
      />,
    )
    expect(med.container.textContent).toContain('氨氯地平')
    fireEvent.click(med.getByRole('button', { name: '仍在按原方案服用' }))
    med.unmount()

    // DocumentUploadCard
    const doc = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([d])\nd = DocumentUploadCard("资料上传", "请上传报告")'}
      />,
    )
    fireEvent.click(doc.getByRole('button', { name: '上传资料' }))
    doc.unmount()

    // ConflictResolveCard
    const cf = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([c])\nc = ConflictResolveCard("核对差异", "三天", "五天", [{"id":"k","label":"按三天"},{"id":"u","label":"改为五天"}])'}
      />,
    )
    fireEvent.click(cf.getByRole('button', { name: '改为五天' }))
    cf.unmount()

    // ConfirmCard
    const confirm = render(
      <PatientOpenUiRenderer
        onIntakeAction={onAction}
        program={'root = Col([confirm])\nconfirm = ConfirmCard("核对预问诊", "近三周活动时胸闷，休息缓解。")'}
      />,
    )
    fireEvent.click(confirm.getByRole('button', { name: '修改补充' }))
    fireEvent.click(confirm.getByRole('button', { name: '确认交给医生' }))
    confirm.unmount()

    expect(received).toEqual([
      { kind: 'message', text: '突然出现' },
      { kind: 'message', text: '压榨感' },
      { kind: 'message', text: '以上都没有' },
      { kind: 'message', text: '2026-12-20' },
      { kind: 'message', text: '8分' },
      { kind: 'message', text: '38.2 ℃' },
      { kind: 'message', text: '仍在按原方案服用' },
      { kind: 'upload' },
      { kind: 'message', text: '改为五天' },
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
