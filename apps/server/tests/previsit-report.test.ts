import { describe, expect, it } from 'vitest'
import { previsitRecognitionResultSchema } from '@clinmesh/contracts/patient-channel'
import { parsePrevisitRecognition } from '../src/modules/outpatient/domain/previsit-ai.ts'

function report(items: object[], kind = 'lab') {
  const result = previsitRecognitionResultSchema.parse(parsePrevisitRecognition(JSON.stringify({ kind, items }), 'lab-report'))
  if (result.status !== 'recognized' || !result.report) throw new Error('缺少报告')
  return result.report
}

describe('预问诊检验检查报告', () => {
  it('逐行比对原单参考区间、单侧界限和明确标记，说明患者能核对的异常点', () => {
    const parsed = report([
      { name: '血红蛋白', value: '109', unit: 'g/L', reference: '115–150' },
      { name: '空腹血糖', value: '6.1', unit: 'mmol/L', reference: '3.9～6.1' },
      { name: '总胆固醇', value: '5.2', unit: 'mmol/L', reference: '<5.2' },
      { name: '白细胞', value: '3.2 ×10⁹/L', flag: 'L' },
      { name: '淋巴细胞百分比', value: '19.1%', reference: '20.0-50.0%' },
      { name: '血小板', value: '179' },
    ])
    expect(parsed.items.map(item => item.status)).toEqual(['low', 'within', 'high', 'low', 'low', 'unknown'])
    expect(parsed.summary).toContain('6 项')
    expect(parsed.summary).toContain('4 项')
    expect(parsed.items[0]?.explanation).toContain('携带氧气')
    expect(parsed.items[0]?.explanation).toContain('115')
    expect(parsed.items[3]?.explanation).toContain('原报告')
    expect(parsed.items[5]?.explanation).toBeUndefined()
  })

  it('标记冲突、单位不一致、区间倒置和不确定数值都不强判高低', () => {
    const parsed = report([
      { name: '血红蛋白', value: '109', reference: '115-150', flag: 'H' },
      { name: '血糖', value: '5 mmol/L', reference: '80-100 mg/dL' },
      { name: '白细胞', value: '5', reference: '10-4' },
      { name: '肌钙蛋白', value: '<5', reference: '0-3' },
      { name: '抗体', value: '阳性' },
    ])
    expect(parsed.items.map(item => item.status)).toEqual(['conflict', 'unknown', 'unknown', 'unknown', 'unknown'])
    expect(parsed.summary).not.toContain('全部正常')
  })

  it('保留单位和数值间的界限，冲突行不静默覆盖，定性项目可比较', () => {
    const parsed = report([
      { name: '白细胞', value: '4', unit: '10⁹/L', reference: '3.5-9.5' },
      { name: '项目甲', value: '阳性', reference: '阴性' },
      { name: '项目乙', value: '4', reference: '3-5', flag: '正常' },
      { name: '项目乙', value: '4', reference: '3-5', flag: 'H' },
      { name: '项目丙', value: '6', reference: 'Take aspirin' },
      { name: '项目丁', value: '7', reference: '138-0000-0000' },
    ])
    expect(parsed.items.map(item => item.status)).toEqual(['within', 'marked', 'conflict', 'unknown', 'unknown'])
    expect(JSON.stringify(parsed)).not.toMatch(/aspirin|138-0000/u)
  })

  it('仅转述检查所见，不凭常识给听阈套用参考值', () => {
    const parsed = report([
      { name: '左耳听阈', value: '45 dB HL' },
      { name: '右耳鼓室图', value: 'B型', flag: '异常' },
    ], 'exam')
    expect(parsed.kind).toBe('exam')
    expect(parsed.items.map(item => item.status)).toEqual(['unknown', 'marked'])
    expect(parsed.items[1]?.explanation).toContain('原报告')
    expect(parsePrevisitRecognition(JSON.stringify({ kind: 'exam', items: [{ name: '检查', value: '建议服用阿司匹林' }] }), 'lab-report')).toBeUndefined()
  })

  it('拒绝带有模型自拟的诊断或泄露个人信息的参考字段', () => {
    for (const item of [{ explanation: '确诊贫血' }, { reference: '姓名测试' }, { flag: '自行购药' }]) {
      expect(parsePrevisitRecognition(JSON.stringify({ items: [{ name: '血红蛋白', value: '100', ...item }] }), 'lab-report')).toBeUndefined()
    }
  })
})
