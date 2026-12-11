import { describe, expect, it } from 'vitest'
import { scanUiConsistencySource } from './lint-ui-consistency.ts'

describe('lint-ui-consistency core rules', () => {
  it('住院医生医嘱与出院源码禁止免责、仿真与内部编号文案，不扩大到护士工作面', () => {
    for (const path of ['apps/web/src/features/inpatient/inpatient-clinical.tsx', 'apps/web/src/features/inpatient/inpatient-discharge.tsx', 'apps/web/src/features/pharmacy/inpatient-order-composer.tsx']) {
      const violations = scanUiConsistencySource(path, '<p>仿真环境 · 合成价目 · 内部编号</p>')
      expect(violations.map(item => item.rule)).toContain('no-clinical-internal-copy')
    }
    expect(scanUiConsistencySource('apps/web/src/features/inpatient/inpatient-nurse-bench.tsx', '<p>仿真环境</p>')).toEqual([])
  })
  it('flags bare HTML controls, disallowed @ui-sdk imports, raw Tailwind colors, and magic hex in tsx', () => {
    const source = [
      `import { Button } from '@ui-sdk/react'`,
      `export function Bad() {`,
      `  return <button className="bg-blue-500" style={{ color: '#ff0000' }}>Save</button>`,
      `}`,
    ].join('\n')

    const violations = scanUiConsistencySource('apps/web/src/app/bad.tsx', source)
    expect(violations.map(v => v.rule)).toEqual(
      expect.arrayContaining([
        'no-direct-ui-sdk-import',
        'no-bare-html-control',
        'no-hardcoded-color',
      ]),
    )
    expect(violations.filter(v => v.rule === 'no-hardcoded-color')).toHaveLength(2)
  })

  it('allows @clinmesh/ui controls, @ui-sdk/react/agent, semantic tokens, and comments', () => {
    const source = [
      `import { Button } from '@clinmesh/ui'`,
      `import { useAgentAction } from '@ui-sdk/react/agent'`,
      `// <button className="bg-red-500">#ff0000</button>`,
      `/* <input className="text-slate-600" /> */`,
      `export function Good() {`,
      `  void useAgentAction`,
      `  return <Button className="bg-surface text-foreground">Save</Button>`,
      `}`,
    ].join('\n')

    expect(scanUiConsistencySource('apps/web/src/app/good.tsx', source)).toEqual([])
  })

  it('does not flag TSX-only bare tags or hex colors in non-tsx files while still catching raw Tailwind palette classes', () => {
    const source = [
      `export const sample = '<button>#123456</button>'`,
      `export const cls = 'text-emerald-600'`,
    ].join('\n')

    const violations = scanUiConsistencySource('apps/web/src/app/helper.ts', source)
    expect(violations).toHaveLength(1)
    expect(violations[0]?.rule).toBe('no-hardcoded-color')
  })
})
