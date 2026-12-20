import { expect, it } from 'vitest'
import { patientBudget, patientLazyOpenUiModule, patientModule } from './patient-entry.ts'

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
  'packages/contracts/src/visit-fact-display.ts',
])('permits %s', id => {
  expect(patientModule(id)).toBe(true)
})

it.each([
  'preact/dist/preact.module.js',
  'zod/v4/classic/index.js',
  'zod/index.js',
  '@openuidev/observability/dist/index.mjs',
  'chart.js/auto/auto.js',
  'packages/openui/src/clinical/index.tsx',
  'apps/web/src/app.tsx',
  'packages/core/src/index.ts',
  'packages/contracts/src/his.ts',
])('rejects %s', id => {
  expect(patientModule(id)).toBe(false)
})

it.each([
  '@openuidev/observability/dist/index.mjs',
  'zod/v4/classic/schemas.js',
  'packages/openui/src/patient/patient-renderer.tsx',
])('permits %s inside lazy patient OpenUI chunk', id => {
  expect(patientLazyOpenUiModule(id)).toBe(true)
})

it.each([
  'chart.js/auto/auto.js',
  'packages/openui/src/clinical/index.tsx',
  'apps/web/src/app.tsx',
  'packages/core/src/index.ts',
  'packages/contracts/src/his.ts',
  'zod/index.js',
])('rejects %s inside lazy patient OpenUI chunk', id => {
  expect(patientLazyOpenUiModule(id)).toBe(false)
})
