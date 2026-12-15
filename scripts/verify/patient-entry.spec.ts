import { expect, it } from 'vitest'
import { patientBudget, patientModule } from './patient-entry.ts'

it('counts shared and dynamic scripts once with an inclusive 1 MB limit', () => {
  const size = (file: string) => file === 'shared.js' ? 100_000 : 450_000
  expect(patientBudget(['main.js', 'shared.js', 'shared.js', 'dynamic.js'], size)).toBe(1_000_000)
  expect(() => patientBudget(['main.js', 'shared.js', 'dynamic.js', 'extra.js'], file => file === 'extra.js' ? 1 : size(file))).toThrow()
})

it.each([
  'react/index.js',
  'react-dom/client.js',
  'packages/ui/src/components/badge.tsx',
  'packages/openui/src/patient/index.tsx',
  'packages/openui/src/validator/index.ts',
  'zod/v4/mini/index.js',
  'packages/contracts/src/patient-channel.ts',
])('permits %s', id => {
  expect(patientModule(id)).toBe(true)
})

it.each([
  'preact/dist/preact.module.js',
  'zod/v4/classic/index.js',
  'zod/index.js',
  'chart.js/auto/auto.js',
  'packages/openui/src/clinical/index.tsx',
  'apps/web/src/app.tsx',
  'packages/core/src/index.ts',
  'packages/contracts/src/his.ts',
])('rejects %s', id => {
  expect(patientModule(id)).toBe(false)
})
