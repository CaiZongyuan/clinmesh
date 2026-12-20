import { describe, expect, it } from 'vitest'
import { PREVISIT_AGENT_TURN_JSON_SCHEMA } from '../src/modules/outpatient/domain/previsit-agent.ts'
import { groundedInterpretation, safetyField } from '../src/modules/outpatient/domain/previsit-intent.ts'

function read(text: string, field: string, value: string, quote = text) {
  return groundedInterpretation({
    intent: 'supplement', facts: [{ field, value, quote, polarity: 'reported', correction: false }], nextField: '',
  }, text)
}

describe('逐字引文与同义表达', () => {
  it.each([
    ['左边耳朵响', '患耳侧别', '左耳'], ['听不清楚', '听力下降', '听力下降'],
    ['喘不上气', '气短', '气短'], ['突然就开始响', '起病方式', '突然出现'],
    ['两只耳朵', '患耳侧别', '双耳'], ['右侧耳朵痛', '患耳侧别', '右耳'],
  ])('保留原话 %s 并允许有据的归类', (text, field, value) => {
    expect(read(text, field, value)?.facts).toMatchObject([{ quote: text, value }])
  })

  it.each([
    ['左边耳朵响', '患耳侧别', '右耳'], ['左边耳朵响', '患耳侧别', '双耳'],
    ['我没有喘不上气', '气短', '气短'], ['胸痛三天', '病程', '四天'],
    ['吃了布洛芬', '诊前用药', '阿司匹林'], ['我爸爸有冠心病', '既往病史', '冠心病'],
  ])('拒绝与 %s 不符的归类', (text, field, value) => {
    expect(read(text, field, value)).toBeUndefined()
  })
  it('拒绝不存在的引文和截断否定后的同义归类', () => {
    expect(read('左边耳朵响', '患耳侧别', '左耳', '左耳响')).toBeUndefined()
    expect(read('我爸爸得过心梗', '既往病史', '心梗', '心梗')).toBeUndefined()
    expect(read('没有听不清楚', '听力下降', '听力下降', '听不清楚')).toBeUndefined()
  })

  it.each(['阿司匹林', '布洛芬', '滴耳液', '硝酸甘油', '救心丸'])('药名 %s 可用于核对和主动补充', name => {
    expect(safetyField('用过' + name + '吗？')).toBe('诊前用药')
    expect(read('胸痛两天，吃了' + name, '诊前用药', name, '吃了' + name)).toBeDefined()
  })
  it.each(['冠心病', '高血脂', '哮喘', '中耳炎', '痛风', '甲亢', '脑梗'])('患者可跨题补充 %s', name => {
    expect(read('我有' + name, '既往病史', name)).toBeDefined()
  })
  it.each(['爸爸', '妈妈', '父亲', '母亲', '兄弟', '姐妹', '家里'])('区分 %s 和患者本人的病史', who => {
    expect(read('我' + who + '得过心梗', '家族史', '心梗')).toBeDefined()
  })
})

it('严格网关仅接收兼容的结构与枚举，长度与条数由服务端校验', () => {
  const schema = PREVISIT_AGENT_TURN_JSON_SCHEMA
  expect(JSON.stringify(schema)).not.toMatch(/"(?:\$schema|minLength|maxLength|maxItems|minItems)":/u)
  expect(schema.properties.interpretation).toMatchObject({
    type: 'object', additionalProperties: false,
    required: ['intent', 'facts', 'nextField'],
    properties: { facts: { items: { additionalProperties: false, required: ['field', 'value', 'quote', 'polarity', 'correction'] } } },
  })
  expect(read('左'.repeat(161), '患耳侧别', '左'.repeat(161))).toBeUndefined()
})
