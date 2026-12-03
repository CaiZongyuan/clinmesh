import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ciCommands,
  createCiPlan,
  readPlaywrightVersion,
  requiredStages,
  resolvePlaywrightInstallArgs,
  stageShards,
  verifyResults,
} from './ci.ts'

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
    expect(requiredStages(plan)).toEqual(['checks', 'unit-server', 'unit', 'browser', 'e2e'])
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

  it('checks frontend production changes with both complete browser projects without Server unit suite', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'apps/web/src/features/outpatient/patient-summary.tsx' },
      { status: 'M', path: 'apps/web/src/features/outpatient/patient-summary.test.tsx' },
      { status: 'M', path: 'packages/ui/src/components/input.tsx' },
    ])

    expect(plan.mode).toBe('frontend')
    expect(requiredStages(plan)).toEqual(['checks', 'unit', 'browser', 'e2e'])
  })

  it('routes pure data-foundation changes to checks, server unit shards, affected packages, and targeted data-governance E2E', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/data-foundation/src/catalog.ts' },
      { status: 'M', path: 'packages/data-foundation/tests/catalog.test.ts' },
    ])

    expect(plan.mode).toBe('backend-packages')
    expect(plan.packages).toEqual(['@clinmesh/data-foundation', '@clinmesh/agent-mirage'])
    expect(requiredStages(plan)).toEqual(['checks', 'unit-server', 'unit', 'e2e'])
    expect(stageShards(plan, 'unit-server')).toEqual(['1/4', '2/4', '3/4', '4/4'])
    expect(stageShards(plan, 'unit')).toEqual(['1/1'])
    expect(stageShards(plan, 'e2e')).toEqual(['1/1'])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/data-foundation', '--filter=@clinmesh/agent-mirage'],
    ])
    expect(ciCommands(plan, 'e2e')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['exec', 'playwright', 'test', '--project=web', 'apps/web/e2e/settings-data-governance\\.spec\\.ts$'],
    ])
  })

  it('routes pure agent-mirage changes to checks, server unit shards, and agent-mirage tests without browser or E2E', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/agent-mirage/src/vfs.ts' },
      { status: 'M', path: 'apps/server/tests/m7-agent-mirage-module.test.ts' },
      { status: 'M', path: 'docs/DATA.md' },
    ])

    expect(plan.mode).toBe('backend-packages')
    expect(plan.packages).toEqual(['@clinmesh/agent-mirage'])
    expect(requiredStages(plan)).toEqual(['checks', 'unit-server', 'unit'])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/agent-mirage'],
    ])
  })

  it('expands backend-packages to include modified data-foundation tests alongside agent-mirage source changes', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/agent-mirage/src/vfs.ts' },
      { status: 'M', path: 'packages/data-foundation/tests/catalog.test.ts' },
    ])

    expect(plan.mode).toBe('backend-packages')
    expect(plan.packages).toEqual(['@clinmesh/data-foundation', '@clinmesh/agent-mirage'])
    expect(requiredStages(plan)).toEqual(['checks', 'unit-server', 'unit', 'e2e'])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/data-foundation', '--filter=@clinmesh/agent-mirage'],
    ])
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
    ['M', 'apps/web/src/shell/role-workspaces.fixture.ts'],
    ['M', 'packages/contracts/src/his.ts'],
    ['M', 'packages/core/src/platform.ts'],
    ['D', 'packages/data-foundation/src/catalog.ts'],
    ['M', 'packages/data-foundation/package.json'],
    ['M', 'packages/agent-mirage/package.json'],
    ['A', 'packages/agent-mirage/tests/new.test.ts'],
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

  it('falls back to full when mixing backend-packages source with frontend or unrelated tests', () => {
    expect(createCiPlan('pull_request', [
      { status: 'M', path: 'packages/agent-mirage/src/vfs.ts' },
      { status: 'M', path: 'packages/ui/src/components/input.tsx' },
    ]).mode).toBe('full')
    expect(createCiPlan('pull_request', [
      { status: 'M', path: 'packages/agent-mirage/src/vfs.ts' },
      { status: 'M', path: 'apps/web/e2e/diagnosis-prescription.spec.ts' },
    ]).mode).toBe('full')
  })

  it('always checks a mainline push in full, even for a documentation or backend-package change', () => {
    expect(createCiPlan('push', [{ status: 'M', path: 'README.md' }]).mode).toBe('full')
    expect(createCiPlan('push', [{ status: 'M', path: 'packages/agent-mirage/src/vfs.ts' }]).mode).toBe('full')
  })

  it.each([undefined, []])('falls back to full checks when the complete diff is unavailable', changes => {
    expect(createCiPlan('pull_request', changes).mode).toBe('full')
  })
})

describe('CI stage execution contracts', () => {
  it('preserves every full check while separating unit-server, unit, browser, and sharded e2e', () => {
    const plan = createCiPlan('push')
    expect(ciCommands(plan, 'checks')).toEqual([
      ['verify:boundaries'], ['typecheck'], ['lint'], ['lint:ui-consistency'], ['perf:ci'],
      ['doc-sync'], ['build'],
    ])
    expect(ciCommands(plan, 'unit-server', '1/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--filter=@clinmesh/server', '--', '--shard=1/4'],
    ])
    expect(ciCommands(plan, 'unit', '1/2')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=!@clinmesh/server', '--', '--shard=1/2'],
      ['test:scripts', '--shard=1/2'],
    ])
    expect(ciCommands(plan, 'browser', '2/2')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:browser', '--shard=2/2'],
    ])
    expect(ciCommands(plan, 'e2e', '1/6')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--shard=1/6', '--grep-invert=@dedicated-e2e'],
      ['test:e2e', '--grep=@surgery-flow'],
    ])
    expect(ciCommands(plan, 'e2e', '2/6')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--shard=2/6', '--grep-invert=@dedicated-e2e'],
    ])
    expect(ciCommands(plan, 'e2e', '6/6')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--shard=6/6', '--grep-invert=@dedicated-e2e'],
      ['test:e2e', '--grep=@pci-flow'],
    ])
  })

  it('keeps all frontend consumers and sharded browser journeys without the full Server unit suite', () => {
    const plan = createCiPlan('pull_request', [{ status: 'M', path: 'packages/ui/src/components/input.tsx' }])
    expect(ciCommands(plan, 'checks')).toContainEqual(['lint:ui-consistency'])
    expect(ciCommands(plan, 'unit', '2/2')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--filter=@clinmesh/docs', '--', '--shard=2/2'],
    ])
    expect(ciCommands(plan, 'browser', '1/2')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:browser', '--shard=1/2'],
    ])
    expect(ciCommands(plan, 'e2e', '1/6').slice(-2)).toEqual([
      ['test:e2e', '--shard=1/6', '--grep-invert=@dedicated-e2e'],
      ['test:e2e', '--grep=@surgery-flow'],
    ])
    expect(ciCommands(plan, 'e2e', '3/6').slice(-1)).toEqual([
      ['test:e2e', '--shard=3/6', '--grep-invert=@dedicated-e2e'],
    ])
    expect(ciCommands(plan, 'e2e', '6/6').slice(-2)).toEqual([
      ['test:e2e', '--shard=6/6', '--grep-invert=@dedicated-e2e'],
      ['test:e2e', '--grep=@pci-flow'],
    ])
  })

  it('expands shards for complete unit-server, unit, browser, and e2e suites', () => {
    const full = createCiPlan('push')
    expect(stageShards(full, 'checks')).toEqual(['1/1'])
    expect(stageShards(full, 'unit-server')).toEqual(['1/4', '2/4', '3/4', '4/4'])
    expect(stageShards(full, 'unit')).toEqual(['1/2', '2/2'])
    expect(stageShards(full, 'browser')).toEqual(['1/2', '2/2'])
    expect(stageShards(full, 'e2e')).toEqual(['1/6', '2/6', '3/6', '4/6', '5/6', '6/6'])

    const frontend = createCiPlan('pull_request', [{ status: 'M', path: 'packages/ui/src/components/input.tsx' }])
    expect(stageShards(frontend, 'unit-server')).toEqual(['1/1'])
    expect(stageShards(frontend, 'unit')).toEqual(['1/2', '2/2'])
    expect(stageShards(frontend, 'browser')).toEqual(['1/2', '2/2'])
    expect(stageShards(frontend, 'e2e')).toEqual(['1/6', '2/6', '3/6', '4/6', '5/6', '6/6'])

    const narrow = [
      createCiPlan('pull_request', [{ status: 'M', path: 'README.md' }]),
      createCiPlan('pull_request', [{ status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' }]),
    ]
    for (const plan of narrow) {
      for (const stage of ['checks', 'unit-server', 'unit', 'browser', 'e2e'] as const) {
        expect(stageShards(plan, stage)).toEqual(['1/1'])
      }
    }
  })

  it.each([
    { name: 'an unsharded complete unit suite', plan: createCiPlan('push'), stage: 'unit' as const, shard: undefined },
    { name: 'an unsharded complete unit-server suite', plan: createCiPlan('push'), stage: 'unit-server' as const, shard: undefined },
    { name: 'a shard outside the browser count', plan: createCiPlan('push'), stage: 'browser' as const, shard: '3/2' },
    { name: 'an unsharded full end-to-end suite', plan: createCiPlan('push'), stage: 'e2e' as const, shard: '1/1' },
    { name: 'a shard outside the e2e count', plan: createCiPlan('push'), stage: 'e2e' as const, shard: '7/6' },
    { name: 'a sharded selected server test', plan: createCiPlan('pull_request', [
      { status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' }]), stage: 'unit-server' as const, shard: '1/4' },
    { name: 'a sharded selected unit test', plan: createCiPlan('pull_request', [
      { status: 'M', path: 'packages/core/tests/example.test.ts' }]), stage: 'unit' as const, shard: '1/2' },
  ])('rejects $name', ({ plan, stage, shard }) => {
    expect(() => ciCommands(plan, stage, shard)).toThrow()
  })

  it('checks a selected Server test from its package and types a selected Web E2E entry', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' },
      { status: 'M', path: 'apps/web/e2e/diagnosis-prescription.spec.ts' },
      { status: 'M', path: 'docs/TESTING.md' },
    ])
    expect(requiredStages(plan)).toEqual(['checks', 'unit-server', 'e2e'])
    expect(ciCommands(plan, 'unit-server')).toEqual([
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

  it('routes ontology, docs, data-foundation, and agent-mirage unit test entries through their owning workspace packages', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/ontology/tests/validator.test.ts' },
      { status: 'M', path: 'apps/docs/src/components/landing-page.test.tsx' },
      { status: 'M', path: 'packages/data-foundation/tests/catalog.test.ts' },
      { status: 'M', path: 'packages/agent-mirage/tests/vfs-and-hide.test.ts' },
    ])
    expect(plan.mode).toBe('tests')
    expect(requiredStages(plan)).toEqual(['checks', 'unit'])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['--filter', '@clinmesh/ontology', 'exec', 'vitest', 'run', 'tests/validator.test.ts'],
      ['--filter', '@clinmesh/docs', 'exec', 'vitest', 'run', 'src/components/landing-page.test.tsx'],
      ['--filter', '@clinmesh/data-foundation', 'exec', 'vitest', 'run', 'tests/catalog.test.ts'],
      ['--filter', '@clinmesh/agent-mirage', 'exec', 'vitest', 'run', 'tests/vfs-and-hide.test.ts'],
    ])
    expect(ciCommands(plan, 'checks')).toEqual([
      ['--filter', '@clinmesh/ontology', 'typecheck'],
      ['--filter', '@clinmesh/docs', 'typecheck'],
      ['--filter', '@clinmesh/data-foundation', 'typecheck'],
      ['--filter', '@clinmesh/agent-mirage', 'typecheck'],
      [
        'exec', 'oxlint', '--deny-warnings',
        'packages/ontology/tests/validator.test.ts',
        'apps/docs/src/components/landing-page.test.tsx',
        'packages/data-foundation/tests/catalog.test.ts',
        'packages/agent-mirage/tests/vfs-and-hide.test.ts',
      ],
    ])
  })
})

describe('Playwright cache resolution and workflow wiring', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('reads @playwright/test version from repository package.json', () => {
    expect(readPlaywrightVersion()).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('switches to install-deps only when cache hit is true and chromium binary directory is present', () => {
    const installArgs = ['exec', 'playwright', 'install', '--with-deps', 'chromium']
    const cacheDir = mkdtempSync(join(tmpdir(), 'clinmesh-pw-cache-'))
    tempDirs.push(cacheDir)

    // Empty cache dir falls back safely even if CI_PLAYWRIGHT_CACHE_HIT=true.
    expect(resolvePlaywrightInstallArgs(installArgs, {
      CI_PLAYWRIGHT_CACHE_HIT: 'true',
      PLAYWRIGHT_BROWSERS_PATH: cacheDir,
    })).toEqual({ args: installArgs, cached: false })

    // Cache hit with chromium directory skips download and runs install-deps.
    mkdirSync(join(cacheDir, 'chromium-1234'))
    expect(resolvePlaywrightInstallArgs(installArgs, {
      CI_PLAYWRIGHT_CACHE_HIT: 'true',
      PLAYWRIGHT_BROWSERS_PATH: cacheDir,
    })).toEqual({ args: ['exec', 'playwright', 'install-deps', 'chromium'], cached: true })

    // Cache miss keeps full install --with-deps.
    expect(resolvePlaywrightInstallArgs(installArgs, {
      CI_PLAYWRIGHT_CACHE_HIT: 'false',
      PLAYWRIGHT_BROWSERS_PATH: cacheDir,
    })).toEqual({ args: installArgs, cached: false })
  })

  it('configures PR concurrency cancellation, PR-only checks turbo cache, sound turbo task cache boundaries, and Playwright cache in GitHub workflows', () => {
    const ciYml = readFileSync('.github/workflows/ci.yml', 'utf8')
    expect(ciYml).toContain('concurrency:')
    expect(ciYml).toContain('cancel-in-progress: ${{ github.event_name == \'pull_request\' }}')
    expect(ciYml).toContain('unit-server:')
    expect(ciYml).toContain('needs.plan.outputs.e2e_shards')
    expect(ciYml.match(/turbo-cache:\s*'true'/g)).toEqual(["turbo-cache: 'true'"])

    const setupYml = readFileSync('.github/actions/ci-setup/action.yml', 'utf8')
    expect(setupYml).toContain("default: 'false'")
    expect(setupYml).toContain("if: inputs.turbo-cache == 'true' && github.event_name == 'pull_request'")
    expect(setupYml).toContain('path: .turbo/cache')

    const stageYml = readFileSync('.github/actions/ci-stage/action.yml', 'utf8')
    expect(stageYml).toContain('path: ~/.cache/ms-playwright')
    expect(stageYml).toContain('playwright-version')

    const turboJson = JSON.parse(readFileSync('turbo.json', 'utf8')) as {
      globalDependencies?: string[]
      tasks: Record<string, { cache?: boolean; dependsOn?: unknown }>
    }
    expect(turboJson.globalDependencies).toEqual(expect.arrayContaining(['tsconfig.base.json', 'package.json', 'pnpm-lock.yaml']))
    expect(turboJson.tasks.test?.dependsOn).toBeUndefined()
    expect(turboJson.tasks.test?.cache).toBe(false)
    expect(turboJson.tasks['@clinmesh/docs#build']?.cache).toBe(false)
  })
})

describe('the final verify result', () => {
  it('fails if an expected test stage was skipped', () => {
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' },
      'unit-server': { result: 'success' },
      unit: { result: 'skipped' }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' },
      'unit-server': { result: 'skipped' },
      unit: { result: 'success' }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
  })

  it.each(['failure', 'cancelled', 'neutral', 'unknown'])('rejects an expected stage with result %s', result => {
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' },
      'unit-server': { result: 'success' },
      unit: { result }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
  })

  it('allows only the explicitly unneeded groups to be skipped', () => {
    const docsPlan = createCiPlan('pull_request', [{ status: 'M', path: 'README.md' }])
    expect(() => verifyResults(docsPlan, {
      plan: { result: 'success' }, checks: { result: 'success' },
      'unit-server': { result: 'skipped' }, unit: { result: 'skipped' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).not.toThrow()
    expect(() => verifyResults(docsPlan, { plan: { result: 'success' }, checks: { result: 'success' } })).toThrow()

    const miragePlan = createCiPlan('pull_request', [{ status: 'M', path: 'packages/agent-mirage/src/vfs.ts' }])
    expect(() => verifyResults(miragePlan, {
      plan: { result: 'success' }, checks: { result: 'success' },
      'unit-server': { result: 'success' }, unit: { result: 'success' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).not.toThrow()
    expect(() => verifyResults(miragePlan, {
      plan: { result: 'success' }, checks: { result: 'success' },
      'unit-server': { result: 'skipped' }, unit: { result: 'success' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).toThrow()
  })
})
