import { describe, expect, it } from 'vitest'
import { indicationLabel } from './laboratory-indication.ts'
import './workspace-en-US.ts'
import { getWorkspaceMessages } from './workspace-i18n.ts'

describe('indicationLabel', () => {
  it('将门诊检验适应证代码映射为规范中英文标签，未知代码原样回退', () => {
    const zh = getWorkspaceMessages('zh-CN')
    const en = getWorkspaceMessages('en-US')

    expect(indicationLabel('clinical-evaluation', zh)).toBe('临床评估')
    expect(indicationLabel('clinical-assessment', zh)).toBe('临床评估')
    expect(indicationLabel('acute-rule-out', zh)).toBe('急症排查')
    expect(indicationLabel('follow-up-recheck', zh)).toBe('复查随访')
    expect(indicationLabel('medication-safety-monitoring', zh)).toBe('用药前 / 安全监测')
    expect(indicationLabel('infection-screening', zh)).toBe('发热 / 感染排查')
    expect(indicationLabel('fever', zh)).toBe('发热')
    expect(indicationLabel('postoperative-monitoring', zh)).toBe('术后监测')
    expect(indicationLabel('custom-code', zh)).toBe('custom-code')

    expect(indicationLabel('clinical-evaluation', en)).toBe('Clinical evaluation')
    expect(indicationLabel('acute-rule-out', en)).toBe('Acute rule-out')
    expect(indicationLabel('follow-up-recheck', en)).toBe('Follow-up recheck')
    expect(indicationLabel('medication-safety-monitoring', en)).toBe('Medication safety monitoring')
    expect(indicationLabel('infection-screening', en)).toBe('Fever / infection screening')
    expect(indicationLabel('fever', en)).toBe('Fever')
    expect(indicationLabel('postoperative-monitoring', en)).toBe('Postoperative monitoring')
  })
})
