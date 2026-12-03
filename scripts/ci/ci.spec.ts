import { describe, expect, it } from 'vitest'
import { ciCommands, createCiPlan, requiredStages, stageShards, verifyResults } from './ci.ts'

describe('CI checks selected for a pull request', () => {
  it('checks ordinary documentation without starting business tests', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'docs/TESTING.md' },
      { status: 'A', path: 'docs/decisions/proposed/process/synthetic-ci-example.md' },
    ])

    expect(plan.mode).toBe('docs')
    expect(requiredStages(plan)).toEqual(['checks'])
  })

  it.each(['A', 'M', 'D'])('checks engineering skill configuration in full for status %s', status => {
    const plan = createCiPlan('pull_request', [
      { status, path: 'docs/engineering/agents/issue-tracker.md' },
      { status: 'M', path: 'README.md' },
    ])

    expect(plan.mode).toBe('full')
    expect(requiredStages(plan)).toEqual(['checks', 'unit', 'browser', 'e2e'])
  })

  it('runs complete changed test files through their owning runners', () => {
    const files = [
      'apps/web/src/features/outpatient/prescription-page.test.tsx',
      'apps/web/e2e/diagnosis-prescription.spec.ts',
    ]
    const plan = createCiPlan('pull_request', files.map(path => ({ status: 'M', path })))

    expect(plan.mode).toBe('tests')
    expect(plan.tests).toEqual(files)
    expect(plan.docs).toBe(false)
    expect(requiredStages(plan)).toEqual(['checks', 'unit', 'e2e'])
  })

  it('checks frontend production changes with both complete browser projects', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'apps/web/src/features/outpatient/patient-summary.tsx' },
      { status: 'M', path: 'apps/web/src/features/outpatient/patient-summary.test.tsx' },
      { status: 'M', path: 'packages/ui/src/components/input.tsx' },
    ])

    expect(plan.mode).toBe('frontend')
    expect(requiredStages(plan)).toEqual(['checks', 'unit', 'browser', 'e2e'])
  })

  it.each([
    ['M', 'apps/web/e2e/fixtures.ts'],
    ['M', 'apps/web/tests/outside-typecheck.test.tsx'],
    ['M', 'apps/web/--help.test.tsx'],
    ['M', 'apps/web/e2e/untyped.browser.test.ts'],
    ['M', 'apps/web/untyped.browser.test.ts'],
    ['A', 'apps/web/src/features/outpatient/new.test.tsx'],
    ['D', 'apps/web/src/features/outpatient/patient-summary.test.tsx'],
    ['R100', 'apps/web/src/features/outpatient/patient-summary.test.tsx'],
    ['M', 'apps/web/src/shell/auth-workflow.tsx'],
    ['M', 'apps/web/src/shell/web-app.tsx'],
    ['M', 'apps/web/src/shell/inpatient-write-intent.ts'],
    ['M', 'packages/contracts/src/his.ts'],
    ['M', 'packages/core/src/platform.ts'],
    ['M', 'apps/server/src/runtime.ts'],
    ['M', 'apps/server/drizzle/0001_initial.sql'],
    ['M', 'pnpm-lock.yaml'],
    ['M', 'playwright.config.ts'],
    ['M', '.github/workflows/ci.yml'],
    ['M', 'apps/cli/skills/clinmesh-doctor/SKILL.md'],
    ['M', 'docs/AGENTS.md'],
    ['M', 'docs/ontology/outpatient/bindings.yaml'],
    ['M', 'docs/ontology/outpatient/README.md'],
    ['M', 'docs/../apps/cli/skills/clinmesh-doctor/SKILL.md'],
  ])('keeps full verification for %s %s', (status, path) => {
    expect(createCiPlan('pull_request', [{ status, path }]).mode).toBe('full')
  })

  it('always checks a mainline push in full, even for a documentation change', () => {
    expect(createCiPlan('push', [{ status: 'M', path: 'README.md' }]).mode).toBe('full')
  })

  it.each([undefined, []])('falls back to full checks when the complete diff is unavailable', changes => {
    expect(createCiPlan('pull_request', changes).mode).toBe('full')
  })
})

describe('CI stage execution contracts', () => {
  it('preserves every full check while separating the three test stages', () => {
    const plan = createCiPlan('push')
    expect(ciCommands(plan, 'checks')).toEqual([
      ['verify:boundaries'], ['typecheck'], ['lint'], ['lint:ui-consistency'], ['perf:ci'],
      ['doc-sync'], ['build'],
    ])
    expect(ciCommands(plan, 'unit', '1/2')).toEqual([['test:packages', '--', '--shard=1/2'], ['test:scripts', '--shard=1/2']])
    expect(ciCommands(plan, 'browser', '2/2')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:browser', '--shard=2/2'],
    ])
    expect(ciCommands(plan, 'e2e')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:e2e', '--grep-invert=@surgery-flow'], ['test:e2e', '--grep=@surgery-flow'],
    ])
  })

  it('keeps all frontend consumers and real browser journeys without the full Server unit suite', () => {
    const plan = createCiPlan('pull_request', [{ status: 'M', path: 'packages/ui/src/components/input.tsx' }])
    expect(ciCommands(plan, 'checks')).toContainEqual(['lint:ui-consistency'])
    const commands = ciCommands(plan, 'unit', '2/2')
    expect(commands).toEqual([['-r', '--filter', '@clinmesh/ui',
      '--filter', '@clinmesh/web', '--filter', '@clinmesh/docs', 'test', '--shard=2/2']])
    expect(ciCommands(plan, 'browser', '1/2')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:browser', '--shard=1/2'],
    ])
    expect(ciCommands(plan, 'e2e').slice(-2)).toEqual([['test:e2e', '--grep-invert=@surgery-flow'], ['test:e2e', '--grep=@surgery-flow']])
  })

  it('splits only complete unit and browser suites into two shards', () => {
    const complete = [createCiPlan('push'),
      createCiPlan('pull_request', [{ status: 'M', path: 'packages/ui/src/components/input.tsx' }])]
    for (const plan of complete) {
      expect(stageShards(plan, 'unit')).toEqual(['1/2', '2/2'])
      expect(stageShards(plan, 'browser')).toEqual(['1/2', '2/2'])
      expect(stageShards(plan, 'checks')).toEqual(['1/1'])
      expect(stageShards(plan, 'e2e')).toEqual(['1/1'])
    }
    const narrow = [createCiPlan('pull_request', [{ status: 'M', path: 'README.md' }]),
      createCiPlan('pull_request', [{ status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' }])]
    for (const plan of narrow) {
      for (const stage of ['checks', 'unit', 'browser', 'e2e'] as const) expect(stageShards(plan, stage)).toEqual(['1/1'])
    }
  })

  it.each([
    { name: 'an unsharded complete unit suite', plan: createCiPlan('push'), stage: 'unit' as const, shard: undefined },
    { name: 'a shard outside the plan', plan: createCiPlan('push'), stage: 'browser' as const, shard: '3/2' },
    { name: 'a sharded end-to-end suite', plan: createCiPlan('push'), stage: 'e2e' as const, shard: '1/2' },
    { name: 'a sharded selected test', plan: createCiPlan('pull_request', [
      { status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' }]), stage: 'unit' as const, shard: '1/2' },
  ])('rejects $name', ({ plan, stage, shard }) => {
    expect(() => ciCommands(plan, stage, shard)).toThrow()
  })

  it('checks a selected Server test from its package and types a selected Web E2E entry', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' },
      { status: 'M', path: 'apps/web/e2e/diagnosis-prescription.spec.ts' },
      { status: 'M', path: 'docs/TESTING.md' },
    ])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['--filter', '@clinmesh/server', 'exec', 'vitest', 'run', 'tests/payment-ledger-migration.test.ts'],
    ])
    expect(ciCommands(plan, 'checks')).toEqual([
      ['--filter', '@clinmesh/server', 'typecheck'],
      ['--filter', '@clinmesh/web', 'typecheck'],
      ['exec', 'tsc', '--noEmit', '-p', 'tsconfig.browser.json'],
      ['exec', 'oxlint', '--deny-warnings', 'apps/server/tests/payment-ledger-migration.test.ts', 'apps/web/e2e/diagnosis-prescription.spec.ts'],
      ['doc-sync'],
    ])
    expect(ciCommands(plan, 'e2e').at(-1)).toEqual([
      'exec', 'playwright', 'test', '--project=web', 'apps/web/e2e/diagnosis-prescription\\.spec\\.ts$',
    ])
  })

  it('routes ontology and docs unit test entries through their owning workspace packages', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/ontology/tests/validator.test.ts' },
      { status: 'M', path: 'apps/docs/src/components/landing-page.test.tsx' },
    ])
    expect(plan.mode).toBe('tests')
    expect(requiredStages(plan)).toEqual(['checks', 'unit'])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['--filter', '@clinmesh/ontology', 'exec', 'vitest', 'run', 'tests/validator.test.ts'],
      ['--filter', '@clinmesh/docs', 'exec', 'vitest', 'run', 'src/components/landing-page.test.tsx'],
    ])
    expect(ciCommands(plan, 'checks')).toEqual([
      ['--filter', '@clinmesh/ontology', 'typecheck'],
      ['--filter', '@clinmesh/docs', 'typecheck'],
      ['exec', 'oxlint', '--deny-warnings', 'packages/ontology/tests/validator.test.ts', 'apps/docs/src/components/landing-page.test.tsx'],
    ])
  })
})

describe('the final verify result', () => {
  it('fails if an expected test stage was skipped', () => {
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' },
      unit: { result: 'skipped' }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
  })

  it.each(['failure', 'cancelled', 'neutral', 'unknown'])('rejects an expected stage with result %s', result => {
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' },
      unit: { result }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
  })

  it('allows only the explicitly unneeded groups to be skipped', () => {
    const plan = createCiPlan('pull_request', [{ status: 'M', path: 'README.md' }])
    expect(() => verifyResults(plan, {
      plan: { result: 'success' }, checks: { result: 'success' },
      unit: { result: 'skipped' }, browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).not.toThrow()
    expect(() => verifyResults(plan, { plan: { result: 'success' }, checks: { result: 'success' } })).toThrow()
  })
})
