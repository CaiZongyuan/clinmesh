import { describe, expect, it } from 'vitest'
import { previsitRecognitionResultSchema } from '@clinmesh/contracts/patient-channel'
import { parsePrevisitRecognition } from '../src/modules/outpatient/domain/previsit-ai.ts'

function extract(reply: unknown) {
  const result = parsePrevisitRecognition(JSON.stringify(reply), 'medication-box')
  if (result) previsitRecognitionResultSchema.parse(result)
  return result?.text
}

describe('预问诊药盒识别', () => {
  it.each(['5 mg × 7 片 × 2 板', '10 mL : 20 mg', '10mg（14片/盒）', '规格：5mg', '5mg×7片×2板', '0.25g/粒×24粒/盒', '每片含0.5克', '10 mL:20 mg', '0.9% 100mL', '12片/板×2板/盒', '5mg/片', '10 mL×6支'])('保留药盒原文规格 %s', value => {
    expect(extract({ items: [{ name: '合成药品', value }] })).toBe('药盒摘录：合成药品 ' + value)
  })

  it('药名可单独摘录，忽略无关字段和空行，兼容不同字段名与数组', () => {
    expect(extract({ kind: 'medication-box', items: [
      { name: '合成胶囊', value: null }, { name: '合成胶囊' }, { name: '' }, null,
      { drugName: '合成口服溶液', strength: '5 mL', manufacturer: '合成药厂' },
    ] })).toBe('药盒摘录：合成胶囊（规格待核对）；合成口服溶液 5 mL')
    expect(extract([{ 药品名称: '合成片', 规格: '1mg*10片' }])).toBe('药盒摘录：合成片 1mg*10片')
    expect(extract({ name: '合成片', value: 10, unit: 'mg' })).toBe('药盒摘录：合成片 10 mg')
  })

  it('保留滴耳液和外用制剂的药名，规格冲突时不选取任一剂量', () => {
    expect(extract({ items: [
      { name: '合成滴耳液', value: '10mg', unit: 'g' },
      { name: '合成外用凝胶', value: '10mg', strength: '50g' },
    ] })).toBe('药盒摘录：合成滴耳液（规格待核对）；合成外用凝胶（规格待核对）')
  })

  it('排除报告、处方、用法、占位药名和个人信息，扫描未展示的项', () => {
    const good = { name: '合成片', value: '10mg' }
    for (const data of [
      { name: '早上吃两片' }, { name: 'Take 2 tablets daily' }, { name: '测试人 男 18岁' },
      { kind: 'lab', items: [good] }, { kind: 'prescription', items: [good] },
      { items: [{ name: '药名', value: '规格' }] }, { items: [{ name: '未知' }] },
      { items: [{ name: '合成片', value: '每次1片' }] }, { items: [{ name: '合成片', value: '吃两片' }] },
      { items: [good, { name: '姓名', value: '测试' }] }, { items: [good], note: '睡前服用' },
      { items: [good, { name: '0000-0000-0000' }] }, { items: [good], usage: '口服，一天三次' },
      { items: [{ name: '血糖', value: '5.2', unit: 'mmol/L', reference: '3.9-6.1' }] },
    ]) expect(extract(data)).toBeUndefined()
  })
})

describe('药盒常见包装与字段级容错', () => {
  it.each([
    '5mg', '0.25g', '10mL', '5mg×7片', '5mg×7片×2板', '0.25g/粒×24粒/盒', '10mg*12片',
    '10mg X 12片', '每片含5毫克', '每袋装6克', '100mg/5mL', '0.5% 5mL', '50μg/喷×120喷',
    '15g:150mg', '10mL×10支', '7cm×10cm×6贴', '每片含A 5mg、B 10mg', '5mL:15mg', '10g×12袋',
  ])('原样保留 %s', specification => {
    expect(extract({ medications: [{ genericName: '合成制剂', specification }] })).toBe('药盒摘录：合成制剂 ' + specification)
  })

  it('支持中文和嵌套列表、空占位及可选字段异常，批准文号不进入摘录', () => {
    expect(extract({ data: { medications: [
      { genericName: '  ', name: '合成片', specification: 'N/A', reference: '  ', flag: '—' },
      { name: '合成胶囊', value: { bad: 1 } }, { genericName: '未知', tradeName: '合成商品名', spec: '5mg', approvalNo: '国药准字H00000000' },
    ] } })).toBe('药盒摘录：合成片（规格待核对）；合成胶囊（规格待核对）；合成商品名 5mg')
    expect(extract({ 药品信息: [{ 通用名称: '合成滴耳液', 药品规格: '5mL:15mg', 厂家: null }] })).toBe('药盒摘录：合成滴耳液 5mL:15mg')
    expect(extract({ items: [{ name: '合成片', value: '特殊包装' }, { name: '合成胶囊', flag: 'H', value: '5mg' }] }))
      .toBe('药盒摘录：合成片（规格待核对）；合成胶囊 5mg')
  })

  it('区分空列表、无有效药名、错误结构与隐私拦截，计数不含原文', () => {
    const reasons: string[] = []
    for (const raw of ['broken', '{"data":{"medications":[]}}', '{"items":[{"value":"5mg"}]}', '{"name":"患者姓名"}']) {
      parsePrevisitRecognition(raw, 'medication-box', reason => reasons.push(reason))
    }
    expect(reasons).toEqual(['invalid-json', 'empty-items', 'missing-drug-name', 'unsafe-content'])
  })
})

it('脱敏统计仅记录各类数量，超深结构安全拒绝', () => {
  const outputs: unknown[] = []
  const data = { items: [{ name: '合成片' }, { name: '合成贴', value: '不明规格' }, { value: '5mg' }] }
  parsePrevisitRecognition(JSON.stringify(data), 'medication-box', undefined, stats => outputs.push(stats))
  expect(outputs).toEqual([{
    rawItemCount: 3, acceptedItemCount: 2, missingName: 1, reportRow: 0,
    invalidSpecification: 1, missingSpecification: 1, duplicateOrLimited: 0,
  }])
  const deep = '['.repeat(10) + '0' + ']'.repeat(10)
  expect(parsePrevisitRecognition(deep, 'medication-box', reason => outputs.push(reason))).toBeUndefined()
  expect(outputs[1]).toBe('too-deep')
})
