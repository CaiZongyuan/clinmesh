import { previsitWidgetSchema } from '@clinmesh/contracts/patient-channel'
import { describe, expect, it } from 'vitest'
import { executeWidgetTool as run, widgetDefinitions } from '../src/modules/outpatient/domain/previsit-widget-tools.ts'

describe('预问诊原生控件工具', () => {
  it('每个工具均有可执行的窄参数，结果通过患者端合同', () => {
    const samples: Record<string, object> = {
      ask_choice: { title: '发作频率', options: ['每天', '每周'] },
      ask_multi_choice: { title: '诱因', options: ['快走', '爬楼'] },
      ask_color: { title: '痰液颜色', options: [{ title: '透明', swatch: 'clear' }, { title: '黄色', swatch: 'yellow' }] },
      ask_body_location: { region: 'front' },
      ask_severity: { scale: 'pain' },
    }
    const names = widgetDefinitions.map(d => d.name)
    expect(names).not.toContain('ask_yes_no')
    expect(run('ask_yes_no', { title: '休息后缓解' })).toBeUndefined()
    expect(new Set(names).size).toBe(names.length)
    expect(names).toEqual(expect.arrayContaining(Object.keys(samples)))
    for (const { name, parameters } of widgetDefinitions) {
      expect(parameters).toMatchObject({ type: 'object', additionalProperties: false })
      expect(JSON.stringify(parameters)).not.toMatch(/\$schema|defaultValue|familyHistory|layout|widgets|questionTool|message/u)
      const args = samples[name] ?? {}
      expect(previsitWidgetSchema.safeParse(run(name, args)).success, name).toBe(true)
      expect(run(name, { ...args, patientId: 'invalid' })).toBeUndefined()
      expect(run(name, { ...args, allergyStatus: 'none-known' })).toBeUndefined()
    }
  })

  it('预设题只由工具名选择，带有原始事实字段和绑定编号', () => {
    expect(run('ask_ear_side', {})).toMatchObject({ id: 'ask_ear_side', options: [
      { title: '左耳', findingLabel: '患耳侧别' }, { title: '右耳' }, { title: '双耳' }, { title: '说不清' },
    ] })
    expect(run('ask_onset', {})?.id).toBe('ask_onset')
    expect(run('ask_duration', {})?.id).toBe('ask_duration')
    expect(run('ask_onset_mode', {})?.id).toBe('ask_onset_mode')
    expect(run('ask_tinnitus_sound', {})?.id).toBe('ask_tinnitus_sound')
    expect(run('ask_dizziness', {})?.id).toBe('dizziness_type')
    expect(run('ask_timeline', {})).toMatchObject({ timingOptions: [] })
  })

  it('独立提问安全项，区分明确否认和不确定', () => {
    for (const [name, id] of [['ask_allergy', 'tail_allergy'], ['ask_chronic', 'tail_chronic'], ['ask_medication', 'tail_pre_med']] as const) {
      const w = run(name, {})
      if (w?.kind !== 'choice_cards') throw new Error(name)
      expect(w.id).toBe(id)
      expect(w.options.at(-1)).toMatchObject({ title: '不确定' })
      expect(w.options.at(-1)?.chronicStatus).not.toBe('none')
      expect(w.options.at(-1)?.allergyStatus).not.toBe('none-known')
      expect(w.options.at(-1)?.preVisitMedication).toBeUndefined()
    }
  })

  it('仅传语义内容，选项编号、布局和数值范围由服务端提供', () => {
    const input = { title: '时长', options: ['<1分钟', '>5分钟'] }
    const result = run('ask_choice', input)
    expect(result).toMatchObject({ kind: 'choice_cards', multi: false, layout: 'capsules', options: [{ title: '＜1分钟' }, { title: '＞5分钟' }] })
    expect(run('ask_choice', input)).toEqual(result)
    expect(run('ask_multi_choice', input)).toMatchObject({ multi: true, layout: 'cards' })
    expect(run('ask_severity', { scale: 'temperature' })).toMatchObject({ unit: '℃', step: 0.5 })
    expect(run('ask_body_location', { region: 'abdomen' })).toMatchObject({ defaultView: 'abdomen' })
  })

  it('拒绝未知工具、重复项、非法色值和控件注入', () => {
    for (const name of ['constructor', '__proto__', 'ask_safety', 'submit']) expect(run(name, {})).toBeUndefined()
    for (const options of [['有', '有。'], ['有'], ['有', ''], ['有', '<script>'], ['有', 'javascript:bad'], [{ title: '有' }, '无']]) {
      expect(run('ask_choice', { title: '症状', options })).toBeUndefined()
    }
    expect(run('ask_color', { title: '颜色', options: [{ title: '透明', swatch: 'clear' }, { title: '红', swatch: '#f00' }] })).toBeUndefined()
    expect(run('ask_duration', { message: '无关' })).toBeUndefined()
  })
})
