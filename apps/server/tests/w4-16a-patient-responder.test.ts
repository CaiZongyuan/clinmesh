import { expect, it } from 'vitest'
import { respondAsSimulatedPatient } from '../src/modules/agent-runtime/index.ts'

it('初诊陌生人设剔除既往就诊，连续人设只携带可见摘要且隐藏诊断重试后降级', async () => {
  const visible = [{ display: '近期血压增高', privateId: 'internal-case-id' }]
  for (const visit of ['initial', 'follow-up', 'aftercare'] as const) {
    let calls = 0
    const reply = await respondAsSimulatedPatient({
      visit, visible, leaks: text => text.includes('隐藏疾病'),
      generate: async (prompt, summary) => {
        calls++
        expect(prompt.includes('第一次')).toBe(visit === 'initial')
        expect(summary).toEqual(visit === 'initial' ? [] : ['近期血压增高'])
        return '隐藏疾病'
      },
    })
    expect(calls).toBe(2)
    expect(reply).toBe('这个我说不清楚，您帮我看看我这是怎么了。')
  }
})
