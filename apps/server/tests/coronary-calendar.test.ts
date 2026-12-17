import { expect, it } from 'vitest'
import { coronaryGoldenCases } from '../src/modules/case-simulation/domain/coronary-golden-cases.ts'

it.each([
  ['2028-01-02', '2027-12-30', '2027'],
  ['2028-03-01', '2028-02-27', '2027'],
  ['2029-12-31', '2029-12-28', '2028'],
] as const)('SYS-03 两例黄金病例按上海就诊日 %s 平移历史、年龄及外院 CTA', (visit, cta, lastYear) => {
  const cases = coronaryGoldenCases(visit)
  for (const id of ['chest-a', 'chest-b'] as const) {
    const { authoredCase, outsideMaterial } = cases[id]
    expect(outsideMaterial.date).toBe(cta)
    expect(authoredCase.indexDateTime.slice(0, 10)).toBe(visit)
    expect(authoredCase.visibleHistory?.at(-1)?.encounterDateTime.slice(0, 4)).toBe(lastYear)
    expect(authoredCase.patient.birthDate.slice(0, 4)).toBe(String(Number(lastYear) + 1 - (id === 'chest-a' ? 56 : 46)))
    expect(authoredCase.persona?.content.openingStatement).toContain(id === 'chest-a' ? '最近三个星期' : '最近两个星期')
    expect(JSON.stringify(authoredCase.persona?.content)).toContain('去年')
  }
})
