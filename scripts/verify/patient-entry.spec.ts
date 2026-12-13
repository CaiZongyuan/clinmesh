import { expect, it } from 'vitest'
import { patientBudget, patientModule } from './patient-entry.ts'

it('counts shared and dynamic scripts once with an inclusive 1 MB limit', () => {
  const size = (file: string) => file === 'shared.js' ? 100_000 : 450_000
  expect(patientBudget(['main.js', 'shared.js', 'shared.js', 'dynamic.js'], size)).toBe(1_000_000)
  expect(() => patientBudget(['main.js', 'shared.js', 'dynamic.js', 'extra.js'], file => file === 'extra.js' ? 1 : size(file))).toThrow()
})
it.each(['react/index.js', 'zod/v4/classic/index.js', 'zod/index.js', '@ui-sdk/react', 'apps/web/src/app.tsx', 'packages/core/src/index.ts'])('rejects %s', id => {
  expect(patientModule(id)).toBe(false)
})
