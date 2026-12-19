import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { planServerShards } from './server-shards.ts'
import {
  DOCS_PORTAL_TRIGGER_PATHS,
  ciCommands,
  createCiPlan,
  executeCiCommand,
  ensureUbuntuAptSources,
  readPlaywrightVersion,
  requiredStages,
  resolvePlaywrightInstallArgs,
  stageShards,
  verifyResults,
} from './ci.ts'

function parseDocsWorkflowPullRequestPaths(workflowContent: string): string[] {
  const lines = workflowContent.replaceAll('\r', '').split('\n')
  let inOn = false
  let onChildIndent: number | undefined
  let inPullRequest = false
  let prChildIndent: number | undefined
  let inPaths = false
  let pathsItemIndent: number | undefined
  const paths: string[] = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const indent = rawLine.length - rawLine.trimStart().length

    if (!inOn) {
      if (indent === 0 && trimmed === 'on:') inOn = true
      continue
    }
    if (indent === 0) break

    if (!inPullRequest) {
      onChildIndent ??= indent
      if (indent === onChildIndent && trimmed === 'pull_request:') inPullRequest = true
      continue
    }
    if (indent <= onChildIndent!) break

    if (!inPaths) {
      prChildIndent ??= indent
      if (indent === prChildIndent && trimmed === 'paths:') inPaths = true
      continue
    }
    if (indent <= prChildIndent!) break

    pathsItemIndent ??= indent
    if (indent !== pathsItemIndent || !trimmed.startsWith('-')) {
      throw new Error(`Unexpected line inside on.pull_request.paths: ${rawLine}`)
    }
    const rawValue = trimmed.slice(1).trim()
    let parsed: string
    if (rawValue.startsWith("'") && rawValue.includes("'", 1)) {
      parsed = rawValue.slice(1, rawValue.indexOf("'", 1))
    } else if (rawValue.startsWith('"') && rawValue.includes('"', 1)) {
      parsed = rawValue.slice(1, rawValue.indexOf('"', 1))
    } else {
      parsed = rawValue.replace(/\s+#.*$/, '').trim()
    }
    if (parsed === '') throw new Error(`Empty path entry inside on.pull_request.paths: ${rawLine}`)
    paths.push(parsed)
  }

  if (paths.length === 0) throw new Error('Failed to parse on.pull_request.paths from .github/workflows/docs.yml')
  return paths
}

describe('CI checks selected for a pull request', () => {
  it('checks ordinary documentation with doc checks and required boot-matrix without starting business tests', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'docs/TESTING.md' },
      { status: 'A', path: 'docs/decisions/proposed/process/synthetic-ci-example.md' },
    ])

    expect(plan.mode).toBe('docs')
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix'])
    expect(ciCommands(plan, 'boot-matrix')).toEqual([['test:boot-matrix']])
  })

  it.each(['A', 'M', 'D'])('checks engineering skill configuration in full for status %s', status => {
    const plan = createCiPlan('pull_request', [
      { status, path: 'docs/engineering/agents/issue-tracker.md' },
      { status: 'M', path: 'README.md' },
    ])

    expect(plan.mode).toBe('full')
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix', 'unit-server', 'unit', 'browser', 'e2e'])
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
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix', 'unit', 'e2e'])
  })

  it('checks frontend production changes with both complete browser projects without Server unit suite', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'apps/web/src/features/outpatient/patient-summary.tsx' },
      { status: 'M', path: 'apps/web/src/features/outpatient/patient-summary.test.tsx' },
      { status: 'M', path: 'packages/ui/src/components/input.tsx' },
    ])

    expect(plan.mode).toBe('frontend')
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix', 'unit', 'browser', 'e2e'])
  })

  it('routes pure data-foundation changes to checks, server unit shards, data-foundation tests, and targeted data-governance E2E without agent-mirage', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/data-foundation/src/catalog.ts' },
      { status: 'M', path: 'packages/data-foundation/tests/catalog.test.ts' },
    ])

    expect(plan.mode).toBe('backend-packages')
    expect(plan.packages).toEqual(['@clinmesh/data-foundation'])
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix', 'unit-server', 'unit', 'e2e'])
    expect(stageShards(plan, 'unit-server')).toEqual(['1/4', '2/4', '3/4', '4/4'])
    expect(stageShards(plan, 'unit')).toEqual(['1/1'])
    expect(stageShards(plan, 'e2e')).toEqual(['1/1'])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/data-foundation'],
    ])
    expect(ciCommands(plan, 'e2e')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['exec', 'playwright', 'test', '--project=web', 'apps/web/e2e/settings-data-governance\\.spec\\.ts$'],
    ])
  })

  it('routes pure agent-mirage changes with docs to checks, server unit shards, agent-mirage and docs portal tests without browser or E2E', () => {
    const withDocsPlan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/agent-mirage/src/vfs.ts' },
      { status: 'M', path: 'apps/server/tests/m7-agent-mirage-module.test.ts' },
      { status: 'M', path: 'docs/DATA.md' },
    ])

    expect(withDocsPlan.mode).toBe('backend-packages')
    expect(withDocsPlan.packages).toEqual(['@clinmesh/agent-mirage'])
    expect(withDocsPlan.docsPortal).toBe(true)
    expect(requiredStages(withDocsPlan)).toEqual(['checks', 'boot-matrix', 'unit-server', 'unit'])
    expect(ciCommands(withDocsPlan, 'checks')).toContainEqual(['build'])
    expect(ciCommands(withDocsPlan, 'unit')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/agent-mirage', '--filter=@clinmesh/docs'],
      ['test:scripts:docs'],
    ])

    const purePlan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/agent-mirage/src/vfs.ts' },
      { status: 'M', path: 'apps/server/tests/m7-agent-mirage-module.test.ts' },
    ])
    expect(purePlan.mode).toBe('backend-packages')
    expect(purePlan.packages).toEqual(['@clinmesh/agent-mirage'])
    expect(purePlan.docsPortal).toBe(false)
    expect(requiredStages(purePlan)).toEqual(['checks', 'boot-matrix', 'unit-server', 'unit'])
    expect(ciCommands(purePlan, 'unit')).toEqual([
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
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix', 'unit-server', 'unit', 'e2e'])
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
      ['verify:boundaries'], ['typecheck'], ['lint'], ['lint:ui-consistency'], ['perf:ci'], ['--filter', '@clinmesh/server', 'guidelines:anchors', '--check'],
      ['doc-sync'], ['build'], ['verify:prod-artifacts'],
    ])
    expect(ciCommands(plan, 'boot-matrix')).toEqual([
      ['test:boot-matrix'],
    ])
    expect(ciCommands(plan, 'unit-server', '1/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--filter=@clinmesh/server', '--', '--shard=1/4'],
    ])
    expect(ciCommands(plan, 'unit', '1/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=!@clinmesh/server', '--filter=!@clinmesh/agent-mirage', '--filter=!@clinmesh/ontology', '--', '--maxWorkers=1', '--shard=1/4'],
      ['test:scripts', '--maxWorkers=1', '--shard=1/4'],
    ])
    expect(ciCommands(plan, 'unit', '4/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=!@clinmesh/server', '--filter=!@clinmesh/agent-mirage', '--filter=!@clinmesh/ontology', '--', '--maxWorkers=1', '--shard=4/4'],
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/agent-mirage', '--filter=@clinmesh/ontology', '--', '--maxWorkers=1'],
      ['test:scripts', '--maxWorkers=1', '--shard=4/4'],
    ])
    expect(ciCommands(plan, 'browser', '2/2')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:browser', '--shard=2/2'],
    ])
    expect(ciCommands(plan, 'e2e', '1/13')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--shard=1/12', '--grep-invert=@dedicated-e2e'],
    ])
    expect(ciCommands(plan, 'e2e', '12/13')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--shard=12/12', '--grep-invert=@dedicated-e2e'],
    ])
    expect(ciCommands(plan, 'e2e', '13/13')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--grep=@dedicated-e2e'],
    ])
  })

  it('keeps all frontend consumers and sharded browser journeys without the full Server unit suite', () => {
    const plan = createCiPlan('pull_request', [{ status: 'M', path: 'packages/ui/src/components/input.tsx' }])
    expect(ciCommands(plan, 'checks')).toContainEqual(['lint:ui-consistency'])
    expect(ciCommands(plan, 'unit', '2/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--filter=@clinmesh/docs', '--', '--maxWorkers=1', '--shard=2/4'],
    ])
    expect(ciCommands(plan, 'browser', '1/2')).toEqual([
      ['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:browser', '--shard=1/2'],
    ])
    expect(ciCommands(plan, 'e2e', '1/13').slice(-1)).toEqual([
      ['test:e2e', '--shard=1/12', '--grep-invert=@dedicated-e2e'],
    ])
    expect(ciCommands(plan, 'e2e', '3/13').slice(-1)).toEqual([
      ['test:e2e', '--shard=3/12', '--grep-invert=@dedicated-e2e'],
    ])
    expect(ciCommands(plan, 'e2e', '13/13').slice(-1)).toEqual([
      ['test:e2e', '--grep=@dedicated-e2e'],
    ])
  })

  it('expands shards for complete unit-server, unit, browser, and e2e suites', () => {
    const full = createCiPlan('push')
    expect(stageShards(full, 'checks')).toEqual(['1/1'])
    expect(stageShards(full, 'boot-matrix')).toEqual(['1/1'])
    expect(stageShards(full, 'unit-server')).toEqual(['1/4', '2/4', '3/4', '4/4'])
    expect(stageShards(full, 'unit')).toEqual(['1/4', '2/4', '3/4', '4/4'])
    expect(stageShards(full, 'browser')).toEqual(['1/2', '2/2'])
    expect(stageShards(full, 'e2e')).toEqual(['1/13', '2/13', '3/13', '4/13', '5/13', '6/13', '7/13', '8/13', '9/13', '10/13', '11/13', '12/13', '13/13'])

    const frontend = createCiPlan('pull_request', [{ status: 'M', path: 'packages/ui/src/components/input.tsx' }])
    expect(stageShards(frontend, 'unit-server')).toEqual(['1/1'])
    expect(stageShards(frontend, 'unit')).toEqual(['1/4', '2/4', '3/4', '4/4'])
    expect(stageShards(frontend, 'browser')).toEqual(['1/2', '2/2'])
    expect(stageShards(frontend, 'e2e')).toEqual(['1/13', '2/13', '3/13', '4/13', '5/13', '6/13', '7/13', '8/13', '9/13', '10/13', '11/13', '12/13', '13/13'])

    const narrow = [
      createCiPlan('pull_request', [{ status: 'M', path: 'README.md' }]),
      createCiPlan('pull_request', [{ status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' }]),
    ]
    for (const plan of narrow) {
      for (const stage of ['checks', 'boot-matrix', 'unit-server', 'unit', 'browser', 'e2e'] as const) {
        expect(stageShards(plan, stage)).toEqual(['1/1'])
      }
    }
  })

  it.each([
    { name: 'an unsharded complete unit suite', plan: createCiPlan('push'), stage: 'unit' as const, shard: undefined },
    { name: 'an unsharded complete unit-server suite', plan: createCiPlan('push'), stage: 'unit-server' as const, shard: undefined },
    { name: 'a shard outside the browser count', plan: createCiPlan('push'), stage: 'browser' as const, shard: '3/2' },
    { name: 'an unsharded full end-to-end suite', plan: createCiPlan('push'), stage: 'e2e' as const, shard: '1/1' },
    { name: 'a shard outside the e2e count', plan: createCiPlan('push'), stage: 'e2e' as const, shard: '14/13' },
    { name: 'a sharded selected server test', plan: createCiPlan('pull_request', [
      { status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' }]), stage: 'unit-server' as const, shard: '1/4' },
    { name: 'a sharded selected unit test', plan: createCiPlan('pull_request', [
      { status: 'M', path: 'packages/core/tests/example.test.ts' }]), stage: 'unit' as const, shard: '1/4' },
  ])('rejects $name', ({ plan, stage, shard }) => {
    expect(() => ciCommands(plan, stage, shard)).toThrow()
  })

  it('checks a selected Server test from its package and types a selected Web E2E entry', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'apps/server/tests/payment-ledger-migration.test.ts' },
      { status: 'M', path: 'apps/web/e2e/diagnosis-prescription.spec.ts' },
      { status: 'M', path: 'docs/TESTING.md' },
    ])
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix', 'unit-server', 'e2e'])
    expect(ciCommands(plan, 'boot-matrix')).toEqual([
      ['test:boot-matrix'],
    ])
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
    expect(requiredStages(plan)).toEqual(['checks', 'boot-matrix', 'unit'])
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

describe('CI docs portal and ontology path-based splitting', () => {
  const skippedDocsBuild = ['exec', 'turbo', 'run', 'build', '--filter=!@clinmesh/docs', '--filter=!@clinmesh/ontology']

  it('keeps DOCS_PORTAL_TRIGGER_PATHS identical to .github/workflows/docs.yml on.pull_request.paths', () => {
    const docsYml = readFileSync('.github/workflows/docs.yml', 'utf8')
    const workflowPaths = parseDocsWorkflowPullRequestPaths(docsYml)

    expect([...DOCS_PORTAL_TRIGGER_PATHS]).toEqual(workflowPaths)
  })

  it('skips docs portal/ontology builds and docs unit tests for pure business code PRs across full, frontend, and backend-packages modes', () => {
    const serverPlan = createCiPlan('pull_request', [{ status: 'M', path: 'apps/server/src/runtime.ts' }])
    expect(serverPlan.mode).toBe('full')
    expect(serverPlan.docsPortal).toBe(false)
    expect(ciCommands(serverPlan, 'checks')).toEqual([
      ['verify:boundaries'], ['typecheck'], ['lint'], ['lint:ui-consistency'], ['perf:ci'], ['--filter', '@clinmesh/server', 'guidelines:anchors', '--check'],
      ['doc-sync'], skippedDocsBuild, ['verify:prod-artifacts'],
    ])
    expect(ciCommands(serverPlan, 'unit', '1/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=!@clinmesh/server', '--filter=!@clinmesh/agent-mirage', '--filter=!@clinmesh/ontology', '--filter=!@clinmesh/docs', '--', '--maxWorkers=1', '--shard=1/4'],
      ['test:scripts:core', '--maxWorkers=1', '--shard=1/4'],
    ])

    const inpatientFrontendPlan = createCiPlan('pull_request', [
      { status: 'M', path: 'apps/web/src/features/inpatient/ward-board.tsx' },
      { status: 'M', path: 'apps/web/src/shell/app-rail.tsx' },
    ])
    expect(inpatientFrontendPlan.mode).toBe('frontend')
    expect(inpatientFrontendPlan.docsPortal).toBe(false)
    expect(ciCommands(inpatientFrontendPlan, 'checks')).toContainEqual(skippedDocsBuild)
    expect(ciCommands(inpatientFrontendPlan, 'checks')).not.toContainEqual(['build'])
    expect(ciCommands(inpatientFrontendPlan, 'unit', '1/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--', '--maxWorkers=1', '--shard=1/4'],
    ])
    expect(ciCommands(inpatientFrontendPlan, 'unit', '2/4')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--', '--maxWorkers=1', '--shard=2/4'],
    ])

    const backendPackagePlan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/data-foundation/src/catalog.ts' },
    ])
    expect(backendPackagePlan.mode).toBe('backend-packages')
    expect(backendPackagePlan.docsPortal).toBe(false)
    expect(ciCommands(backendPackagePlan, 'checks')).toContainEqual(skippedDocsBuild)
    expect(ciCommands(backendPackagePlan, 'checks')).not.toContainEqual(['build'])
    expect(ciCommands(backendPackagePlan, 'unit')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/data-foundation'],
    ])

    for (const businessPath of [
      'apps/server/src/runtime.ts',
      'apps/cli/src/index.ts',
      'apps/server/package.json',
      'apps/server/AGENTS.md',
      'packages/agent-mirage/src/vfs.ts',
      'packages/data-foundation/src/catalog.ts',
      'apps/web/src/features/inpatient/ward-board.tsx',
    ]) {
      const plan = createCiPlan('pull_request', [{ status: 'M', path: businessPath }])
      expect(plan.docsPortal, businessPath).toBe(false)
      expect(ciCommands(plan, 'checks'), businessPath).toContainEqual(skippedDocsBuild)
    }
  })

  it.each([
    { pattern: 'README.md', path: 'README.md', companion: 'apps/server/src/runtime.ts', expectedMode: 'full' as const },
    { pattern: 'AGENTS.md', path: 'AGENTS.md', expectedMode: 'full' as const },
    { pattern: 'GLOSSARY-MAP.md', path: 'GLOSSARY-MAP.md', expectedMode: 'full' as const },
    { pattern: 'docs/**', path: 'docs/ARCHITECTURE.md', companion: 'apps/server/src/runtime.ts', expectedMode: 'full' as const },
    { pattern: 'docs/** (ontology)', path: 'docs/ontology/outpatient/bindings.yaml', expectedMode: 'full' as const },
    { pattern: 'packages/ontology/**', path: 'packages/ontology/src/validator.ts', expectedMode: 'full' as const },
    { pattern: 'packages/contracts/src/**', path: 'packages/contracts/src/his-operations.ts', expectedMode: 'full' as const },
    { pattern: 'packages/contracts/src/** (agent-capabilities)', path: 'packages/contracts/src/agent-capabilities.ts', expectedMode: 'full' as const },
    { pattern: 'packages/contracts/src/** (agent-sessions)', path: 'packages/contracts/src/agent-sessions.ts', expectedMode: 'full' as const },
    { pattern: 'packages/core/src/**', path: 'packages/core/src/index.ts', expectedMode: 'full' as const },
    { pattern: 'packages/ui/**', path: 'packages/ui/src/components/input.tsx', expectedMode: 'frontend' as const },
    { pattern: 'apps/docs/**', path: 'apps/docs/src/components/landing-page.tsx', expectedMode: 'full' as const },
    { pattern: 'apps/docs/scripts/**', path: 'apps/docs/scripts/project-doc-site.ts', expectedMode: 'full' as const },
    { pattern: 'apps/web/package.json', path: 'apps/web/package.json', expectedMode: 'full' as const },
    { pattern: 'apps/web/src/features/outpatient/**', path: 'apps/web/src/features/outpatient/patient-summary.tsx', expectedMode: 'frontend' as const },
    { pattern: 'apps/web/src/shell/workspace-i18n.ts', path: 'apps/web/src/shell/workspace-i18n.ts', expectedMode: 'frontend' as const },
    { pattern: 'package.json', path: 'package.json', expectedMode: 'full' as const },
    { pattern: 'pnpm-lock.yaml', path: 'pnpm-lock.yaml', expectedMode: 'full' as const },
    { pattern: 'pnpm-workspace.yaml', path: 'pnpm-workspace.yaml', expectedMode: 'full' as const },
    { pattern: 'scripts/verify/verify-docs.ts', path: 'scripts/verify/verify-docs.ts', expectedMode: 'full' as const },
    { pattern: 'scripts/verify/verify-ontology.ts', path: 'scripts/verify/verify-ontology.ts', expectedMode: 'full' as const },
    { pattern: 'scripts/verify/verify-agent-note-format.ts', path: 'scripts/verify/verify-agent-note-format.ts', expectedMode: 'full' as const },
    { pattern: 'scripts/verify/agent-note-tree.ts', path: 'scripts/verify/agent-note-tree.ts', expectedMode: 'full' as const },
    { pattern: '.github/workflows/docs.yml', path: '.github/workflows/docs.yml', expectedMode: 'full' as const },
  ])('includes full build and docs unit tests when touching $pattern ($path)', ({ path, companion, expectedMode }) => {
    const changes = companion
      ? [{ status: 'M', path: companion }, { status: 'M', path }]
      : [{ status: 'M', path }]
    const plan = createCiPlan('pull_request', changes)

    expect(plan.mode).toBe(expectedMode)
    expect(plan.docsPortal).toBe(true)
    expect(ciCommands(plan, 'checks')).toContainEqual(['build'])
    expect(ciCommands(plan, 'checks')).not.toContainEqual(skippedDocsBuild)

    const unitCommands = ciCommands(plan, 'unit', '1/4')
    if (expectedMode === 'frontend') {
      expect(unitCommands).toEqual([
        ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--filter=@clinmesh/docs', '--', '--maxWorkers=1', '--shard=1/4'],
        ['test:scripts:docs', '--maxWorkers=1'],
      ])
      expect(ciCommands(plan, 'unit', '2/4')).toEqual([
        ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--filter=@clinmesh/docs', '--', '--maxWorkers=1', '--shard=2/4'],
      ])
    } else {
      expect(unitCommands).toEqual([
        ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=!@clinmesh/server', '--filter=!@clinmesh/agent-mirage', '--filter=!@clinmesh/ontology', '--', '--maxWorkers=1', '--shard=1/4'],
        ['test:scripts', '--maxWorkers=1', '--shard=1/4'],
      ])
    }
  })

  it('includes docs portal unit tests and docs script tests for backend-packages PRs touching documentation', () => {
    const plan = createCiPlan('pull_request', [
      { status: 'M', path: 'packages/data-foundation/src/catalog.ts' },
      { status: 'M', path: 'docs/DATA.md' },
    ])
    expect(plan.mode).toBe('backend-packages')
    expect(plan.docsPortal).toBe(true)
    expect(ciCommands(plan, 'checks')).toContainEqual(['build'])
    expect(ciCommands(plan, 'unit')).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/data-foundation', '--filter=@clinmesh/docs'],
      ['test:scripts:docs'],
    ])
  })

  it('fails closed to full docs build and docs unit tests for mainline push, unavailable diff, unsafe paths, and unexpected statuses', () => {
    for (const plan of [
      createCiPlan('push', [{ status: 'M', path: 'apps/server/src/runtime.ts' }]),
      createCiPlan('pull_request', undefined),
      createCiPlan('pull_request', []),
      createCiPlan('pull_request', [{ status: 'M', path: 'docs/../apps/server/src/runtime.ts' }]),
      createCiPlan('pull_request', [{ status: 'R100', path: 'apps/server/src/runtime.ts' }]),
    ]) {
      expect(plan.mode).toBe('full')
      expect(plan.docsPortal).toBe(true)
      expect(ciCommands(plan, 'checks')).toContainEqual(['build'])
      expect(ciCommands(plan, 'unit', '1/4')).toEqual([
        ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=!@clinmesh/server', '--filter=!@clinmesh/agent-mirage', '--filter=!@clinmesh/ontology', '--', '--maxWorkers=1', '--shard=1/4'],
        ['test:scripts', '--maxWorkers=1', '--shard=1/4'],
      ])
    }
  })

  it('keeps local pnpm check and test:scripts running full workspace tests and builds while partitioning core vs docs scripts cleanly', () => {
    const rootPackage = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(rootPackage.scripts.build).toBe('turbo run build')
    expect(rootPackage.scripts.check).toContain('pnpm test')
    expect(rootPackage.scripts.check).toContain('pnpm build')
    expect(rootPackage.scripts.check).not.toContain('--filter=!@clinmesh/docs')

    const parseVitestFiles = (script: string | undefined): string[] => {
      expect(script).toBeDefined()
      const parts = script!.trim().split(/\s+/)
      expect(parts.slice(0, 2)).toEqual(['vitest', 'run'])
      return parts.slice(2)
    }
    const allScripts = parseVitestFiles(rootPackage.scripts['test:scripts'])
    const coreScripts = parseVitestFiles(rootPackage.scripts['test:scripts:core'])
    const docsScripts = parseVitestFiles(rootPackage.scripts['test:scripts:docs'])

    expect(docsScripts).toEqual(['apps/docs/scripts/project-doc-site.spec.ts'])
    expect(coreScripts.some(file => file.startsWith('apps/docs/'))).toBe(false)
    expect(allScripts).toEqual([...coreScripts, ...docsScripts])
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
    expect(ciYml).toContain('boot_matrix: ${{ steps.plan.outputs.boot_matrix }}')
    expect(ciYml).toContain('boot-matrix:')
    expect(ciYml).toContain('acceptance-cases:')
    expect(ciYml).toContain('pnpm verify:acceptance-cases')
    // ci-setup 会执行 `ci.ts prepare`，它读取 CI_PLAN；凡用 ci-setup 的作业都必须注入计划。
    const setupJobs = ciYml.split(/\n {2}(?=[a-z][a-z-]*:\n)/).slice(1)
      .filter(job => job.includes('uses: ./.github/actions/ci-setup'))
    expect(setupJobs.map(job => job.slice(0, job.indexOf(':')))).toContain('acceptance-cases')
    for (const job of setupJobs) {
      expect(job, job.slice(0, job.indexOf(':'))).toContain('CI_PLAN: ${{ needs.plan.outputs.selection }}')
    }
    expect(ciYml).toContain('needs: [plan, checks, boot-matrix, acceptance-cases, unit-server, unit, browser, e2e, offline-smoke, release-artifacts]')
    expect(ciYml).toContain('unit-server:')
    expect(ciYml).toContain('needs.plan.outputs.e2e_shards')
    const e2eJob = ciYml.split('\n  e2e:\n')[1]?.split(/\n  \S/)[0]
    expect(e2eJob).toContain('\n    env:\n      PLAYWRIGHT_WORKERS: 1\n')
    expect(ciYml.match(/PLAYWRIGHT_WORKERS/g)).toEqual(['PLAYWRIGHT_WORKERS'])
    expect(ciYml.match(/turbo-cache:\s*'true'/g)).toEqual(["turbo-cache: 'true'"])

    const setupYml = readFileSync('.github/actions/ci-setup/action.yml', 'utf8')
    expect(setupYml).toContain("default: 'false'")
    expect(setupYml).toContain("if: inputs.turbo-cache == 'true' && github.event_name == 'pull_request'")
    expect(setupYml).toContain('path: .turbo/cache')

    const stageYml = readFileSync('.github/actions/ci-stage/action.yml', 'utf8')
    expect(stageYml).toContain("if: inputs.stage != 'boot-matrix'")
    expect(stageYml).toContain("if: inputs.stage != 'boot-matrix' && steps.fingerprint.outputs.key != ''")
    expect(stageYml).toContain("if: inputs.stage != 'boot-matrix' && steps.run.outputs.saved == 'true'")
    expect(stageYml).toContain('uses: ./.github/actions/playwright-cache')
    expect(stageYml).toMatch(/inputs.stage == 'checks'[\s\S]*run: node scripts\/ci\/ci.ts install-playwright[\s\S]*run: node scripts\/ci\/ci.ts run/)
    const cacheYml = readFileSync('.github/actions/playwright-cache/action.yml', 'utf8')
    expect(cacheYml).toContain('path: ~/.cache/ms-playwright')
    expect(cacheYml).toContain('node scripts/ci/ci.ts playwright-version')
    expect(cacheYml).toContain('key: playwright-${{ runner.os }}-${{ runner.arch }}-${{ steps.version.outputs.version }}')
    const docsYml = readFileSync('.github/workflows/docs.yml', 'utf8')
    expect(docsYml).toContain('uses: ./.github/actions/playwright-cache')
    expect(docsYml).toContain('CI_PLAYWRIGHT_CACHE_HIT: ${{ steps.playwright-cache.outputs.cache-hit }}')
    expect(docsYml).toContain('run: node scripts/ci/ci.ts install-playwright')
    expect(docsYml).toContain('pnpm install --frozen-lockfile')

    const turboJson = JSON.parse(readFileSync('turbo.json', 'utf8')) as {
      globalDependencies?: string[]
      tasks: Record<string, { cache?: boolean; dependsOn?: unknown }>
    }
    expect(turboJson.globalDependencies).toEqual(expect.arrayContaining(['tsconfig.base.json', 'package.json', 'pnpm-lock.yaml']))
    expect(turboJson.tasks.test?.dependsOn).toBeUndefined()
    expect(turboJson.tasks.test?.cache).toBe(false)
    expect(turboJson.tasks['@clinmesh/docs#build']?.cache).toBe(false)

    const rootPkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }
    expect(rootPkg.scripts.typecheck).toContain('turbo run typecheck --concurrency=2')

    const serverPkg = JSON.parse(readFileSync('apps/server/package.json', 'utf8')) as { scripts: Record<string, string> }
    expect(serverPkg.scripts['typecheck:src']).toContain('tsconfig.src.json')
    expect(serverPkg.scripts['typecheck:tests']).toContain('tsconfig.tests.json')
    expect(serverPkg.scripts.typecheck).toBe('pnpm run typecheck:src && pnpm run typecheck:tests')

    const serverSrcTsconfig = JSON.parse(readFileSync('apps/server/tsconfig.src.json', 'utf8')) as {
      compilerOptions?: { composite?: boolean; declaration?: boolean; emitDeclarationOnly?: boolean }
      include?: string[]
    }
    expect(serverSrcTsconfig.compilerOptions).toMatchObject({
      composite: true,
      declaration: true,
      emitDeclarationOnly: true,
    })
    expect(serverSrcTsconfig.include).toEqual(expect.arrayContaining(['src/**/*.ts', 'src/**/*.json']))

    const serverTestsTsconfig = JSON.parse(readFileSync('apps/server/tsconfig.tests.json', 'utf8')) as {
      compilerOptions?: { noEmit?: boolean }
      references?: Array<{ path: string }>
      include?: string[]
    }
    expect(serverTestsTsconfig.compilerOptions?.noEmit).toBe(true)
    expect(serverTestsTsconfig.references).toEqual([{ path: './tsconfig.src.json' }])
    expect(serverTestsTsconfig.include).toEqual(expect.arrayContaining(['src/**/*.d.ts', 'tests/**/*.ts']))
  })
})

describe('Ubuntu apt source preflight', () => {
  function fixture(sources: Record<string, string> = {}, codename = 'resolute') {
    const files = new Map(Object.entries({
      '/etc/os-release': `ID=ubuntu\nVERSION_CODENAME="${codename}"\n`,
      ...sources,
    }))
    const run = vi.fn<(command: string, args: string[], input?: string) => void>((command, args, input) => {
      if (command !== 'sudo') return
      if (args[1] === 'tee') files.set(args[2]!, input!)
      if (args[1] === 'cp') {
        const backup = args[5]!
        if (files.has(backup)) files.set(`${backup}.~1~`, files.get(backup)!)
        files.set(backup, files.get(args[4]!)!)
      }
    })
    const system = {
      platform: 'linux',
      readFile: (path: string) => {
        const content = files.get(path)
        if (content === undefined) throw new Error(`ENOENT: ${path}`)
        return content
      },
      sourceFiles: () => [...files.keys()].filter(path => /\.(list|sources)$/.test(path)),
      run,
    }
    return { files, run, check: (refresh = false) => ensureUbuntuAptSources(refresh, system) }
  }

  const officialSource = `Types: deb
URIs: http://azure.archive.ubuntu.com/ubuntu
Suites: resolute resolute-updates resolute-security
Components: main universe
`

  it.each(['resolute', 'noble'])('adds signed deb822 archives for the current release %s before updating apt', codename => {
    const apt = fixture({
      '/etc/apt/sources.list.d/microsoft.list': 'deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n',
    }, codename)
    apt.check()
    const write = apt.run.mock.calls.find(([command, args]) => command === 'sudo' && args.includes('tee'))
    expect(write?.[1]).toContain('/etc/apt/sources.list.d/clinmesh-ubuntu.sources')
    expect(write?.[2]).toContain(`Suites: ${codename} ${codename}-updates ${codename}-backports\n`)
    expect(write?.[2]).toContain('URIs: http://azure.archive.ubuntu.com/ubuntu\n')
    expect(write?.[2]).toContain(`URIs: http://security.ubuntu.com/ubuntu\nSuites: ${codename}-security\n`)
    expect(write?.[2]?.match(/Components: main universe/g)).toHaveLength(2)
    expect(write?.[2]?.match(/Signed-By: \/usr\/share\/keyrings\/ubuntu-archive-keyring.gpg/g)).toHaveLength(2)
    expect(apt.run.mock.calls.at(-1)?.[1]).toEqual(['-n', 'apt-get', 'update'])
  })

  it.each([
    { '/etc/apt/sources.list.d/ubuntu.sources': officialSource },
    { '/etc/apt/sources.list': ['resolute', 'resolute-updates', 'resolute-security'].map(suite =>
      `deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu ${suite} main universe`).join('\n') },
    {
      '/etc/apt/sources.list.d/ubuntu.sources': officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'mirror+file:/etc/apt/apt-mirrors.txt'),
      '/etc/apt/apt-mirrors.txt': 'http://azure.archive.ubuntu.com/ubuntu/ priority:1\nhttp://archive.ubuntu.com/ubuntu/ priority:2\n',
    },
    {
      '/etc/apt/sources.list': ['resolute', 'resolute-updates', 'resolute-security'].map(suite =>
        `deb mirror+file:/etc/apt/apt-mirrors.txt ${suite} main universe`).join('\n'),
      '/etc/apt/apt-mirrors.txt': 'http://archive.ubuntu.com/ubuntu/\n',
    },
  ])('leaves complete active Ubuntu sources unchanged: %j', sources => {
    const apt = fixture(sources)
    const original = new Map(apt.files)
    apt.check()
    expect(apt.run).not.toHaveBeenCalled()
    expect(apt.files).toEqual(original)
    apt.check(true)
    expect(apt.run.mock.calls).toEqual([['sudo', ['-n', 'apt-get', 'update']]])
    expect(apt.files).toEqual(original)
  })

  it.each([
    officialSource.replace('Types: deb', 'Enabled: no\nTypes: deb'),
    officialSource.replace('Types: deb', 'Types: deb-src'),
    officialSource.replace('main universe', 'main'),
    officialSource.replace(' resolute-security', ''),
    officialSource.replaceAll('resolute', 'noble'),
    officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'https://archive.ubuntu.com.example.test/ubuntu'),
  ])('repairs disabled, incomplete, or unavailable Ubuntu sources', source => {
    const apt = fixture({ '/etc/apt/sources.list.d/ubuntu.sources': source })
    apt.check()
    expect(apt.run.mock.calls.some(([, args]) => args.includes('tee'))).toBe(true)
  })

  it.each([
    { name: 'missing', mirrorlist: undefined, enabled: '', spacing: '\n\n' },
    { name: 'empty', mirrorlist: '', enabled: 'Enabled: yes\n', spacing: '\n\n\n' },
    { name: 'comments only', mirrorlist: '# unavailable\n  \n', enabled: 'eNaBlEd: yes\n', spacing: '\n\n' },
  ])('backs up and disables an Ubuntu deb822 stanza with a $name mirrorlist while preserving third-party stanzas', ({ mirrorlist, enabled, spacing }) => {
    const path = '/etc/apt/sources.list.d/ubuntu.sources'
    const mirrorPath = '/etc/apt/apt-mirrors.txt'
    const thirdParty = 'Types: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod\nSuites: resolute\nComponents: main\n'
    const source = `${thirdParty}${spacing}${enabled}${officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', `mirror+file:${mirrorPath}`)}`
    const apt = fixture({ [path]: source, ...(mirrorlist === undefined ? {} : { [mirrorPath]: mirrorlist }) })
    apt.check()
    expect(apt.files.get(`${path}.clinmesh-backup`)).toBe(source)
    expect(apt.files.get(path)).toBe(`${thirdParty}${spacing}Enabled: no\n${officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', `mirror+file:${mirrorPath}`)}`)
    expect(apt.files.get('/etc/apt/sources.list.d/clinmesh-ubuntu.sources')).toContain('URIs: http://azure.archive.ubuntu.com/ubuntu\n')
    expect(apt.files.get('/etc/apt/sources.list.d/clinmesh-ubuntu.sources')).toContain('Suites: resolute-security\n')
    expect(apt.run.mock.calls.at(-1)?.[1]).toEqual(['-n', 'apt-get', 'update'])
    const calls = apt.run.mock.calls
    expect(calls.findIndex(([, args]) => args.includes('cp'))).toBeLessThan(calls.findIndex(([, args]) => args[1] === 'tee' && args[2] === path))
    const repaired = new Map(apt.files)
    apt.run.mockClear()
    apt.check()
    expect(apt.files).toEqual(repaired)
    expect(apt.run).not.toHaveBeenCalled()
  })

  it.each(['/etc/apt/sources.list', '/etc/apt/sources.list.d/ubuntu.list'])('comments out only broken Ubuntu lines in %s and preserves an existing backup', path => {
    const ubuntu = ['resolute', 'resolute-updates', 'resolute-security'].map(suite =>
      `deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] mirror+file:/etc/apt/apt-mirrors.txt ${suite} main universe`)
    ubuntu.push('deb-src mirror+file:/etc/apt/apt-mirrors.txt resolute-updates main')
    const other = '# existing configuration\ndeb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\ndeb http://archive.ubuntu.com/ubuntu resolute-backports main universe\n'
    const apt = fixture({ [path]: `${other}${ubuntu.join('\n')}\n`, [`${path}.clinmesh-backup`]: 'earlier original\n' })
    apt.check()
    expect(apt.files.get(path)).toBe(`${other}${ubuntu.map(line => `# ${line}`).join('\n')}\n`)
    expect(apt.files.get(`${path}.clinmesh-backup`)).toBe(`${other}${ubuntu.join('\n')}\n`)
    expect(apt.files.get(`${path}.clinmesh-backup.~1~`)).toBe('earlier original\n')
    expect(apt.files.get('/etc/apt/sources.list.d/clinmesh-ubuntu.sources')).toContain('Components: main universe\n')
    expect(apt.run.mock.calls.at(-1)?.[1]).toEqual(['-n', 'apt-get', 'update'])
  })

  it('disables a broken mirrorlist even when other official sources already provide complete coverage', () => {
    const path = '/etc/apt/sources.list.d/broken.sources'
    const broken = officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'mirror+file:/etc/apt/missing-mirrors.txt')
    const apt = fixture({ '/etc/apt/sources.list.d/ubuntu.sources': officialSource, [path]: broken })
    apt.check()
    expect(apt.files.get('/etc/apt/sources.list.d/ubuntu.sources')).toBe(officialSource)
    expect(apt.files.get(path)).toBe(`Enabled: no\n${broken}`)
    expect(apt.files.get(`${path}.clinmesh-backup`)).toBe(broken)
    expect(apt.run.mock.calls.at(-1)?.[1]).toEqual(['-n', 'apt-get', 'update'])
  })

  it('backs up a broken managed replacement file before writing the active replacement', () => {
    const path = '/etc/apt/sources.list.d/clinmesh-ubuntu.sources'
    const source = officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'mirror+file:/etc/apt/missing-mirrors.txt')
    const apt = fixture({ [path]: source })
    apt.check()
    expect(apt.files.get(`${path}.clinmesh-backup`)).toBe(source)
    expect(apt.files.get(path)).toContain('URIs: http://azure.archive.ubuntu.com/ubuntu\n')
    expect(apt.files.get(path)).not.toMatch(/mirror\+file:|Enabled: no/)
    expect(apt.run.mock.calls.at(-1)?.[1]).toEqual(['-n', 'apt-get', 'update'])
  })

  it('preserves usable local mirrorlists, disabled entries, and third-party mirrorlists during a repair', () => {
    const ubuntu = officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'mirror+file:/etc/apt/apt-mirrors.txt')
      .replace(' resolute-security', '')
    const thirdParty = 'Types: deb\nURIs: mirror+file:/etc/apt/microsoft-mirrors.txt\nSuites: resolute\nComponents: main\n'
    const disabled = `Enabled: no\n${officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'mirror+file:/etc/apt/missing-mirrors.txt')}`
    const sources = {
      '/etc/apt/sources.list.d/ubuntu.sources': ubuntu,
      '/etc/apt/apt-mirrors.txt': 'http://archive.ubuntu.com/ubuntu\n',
      '/etc/apt/sources.list.d/microsoft.sources': thirdParty,
      '/etc/apt/sources.list.d/signed-third-party.sources': thirdParty.replace('Types: deb', 'Signed-By: /etc/apt/keyrings/vendor.gpg\nTypes: deb').replace('Components: main', 'Components: main universe'),
      '/etc/apt/sources.list.d/microsoft.list': 'deb mirror+file:/etc/apt/microsoft-mirrors.txt resolute main\n',
      '/etc/apt/sources.list.d/disabled.sources': disabled,
    }
    const apt = fixture(sources)
    apt.check()
    for (const [path, content] of Object.entries(sources)) {
      expect(apt.files.get(path)).toBe(content)
      expect(apt.files.has(`${path}.clinmesh-backup`)).toBe(false)
    }
    expect(apt.files.get('/etc/apt/sources.list.d/clinmesh-ubuntu.sources')).toContain('Suites: resolute-security\n')
  })

  it('preserves a broken stanza when its mirrorlist is readable and contains third-party archives', () => {
    const path = '/etc/apt/sources.list.d/third-party.sources'
    const source = officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'mirror+file:/etc/apt/vendor-mirrors.txt')
    const apt = fixture({ [path]: source, '/etc/apt/vendor-mirrors.txt': 'https://packages.microsoft.com/ubuntu/26.04/prod\n' })
    apt.check()
    expect(apt.files.get(path)).toBe(source)
    expect(apt.files.has(`${path}.clinmesh-backup`)).toBe(false)
  })

  it('stops before changing a broken original source if its backup fails', () => {
    const path = '/etc/apt/sources.list.d/ubuntu.sources'
    const source = officialSource.replace('http://azure.archive.ubuntu.com/ubuntu', 'mirror+file:/etc/apt/missing-mirrors.txt')
    const apt = fixture({ [path]: source })
    apt.run.mockImplementation((command, args) => {
      if (command === 'sudo' && args.includes('cp')) throw new Error('backup failed')
    })
    expect(() => apt.check()).toThrow('backup failed')
    expect(apt.files.get(path)).toBe(source)
    expect(apt.run.mock.calls.some(([, args]) => args[1] === 'tee' && args[2] === path || args.includes('apt-get'))).toBe(false)
  })

  it('falls back to archive.ubuntu.com when the Azure mirror cannot serve the release', () => {
    const apt = fixture()
    apt.run.mockImplementation((command, args) => {
      if (command === 'curl' && args.some(arg => arg.startsWith('http://azure.archive.ubuntu.com/'))) throw new Error('mirror unreachable')
    })
    apt.check()
    const write = apt.run.mock.calls.find(([, args]) => args.includes('tee'))
    expect(write?.[2]).toContain('URIs: http://archive.ubuntu.com/ubuntu\n')
    expect(write?.[2]).not.toContain('azure.archive.ubuntu.com')
  })

  it('stops before writing sources if neither mirror is reachable', () => {
    const apt = fixture()
    apt.run.mockImplementation(() => { throw new Error('unreachable') })
    expect(() => apt.check()).toThrow('Ubuntu 归档镜像均不可达')
    expect(apt.run.mock.calls.some(([, args]) => args.includes('tee') || args.includes('apt-get'))).toBe(false)
  })

  it('propagates apt update failure instead of attempting installation with stale indexes', async () => {
    const apt = fixture()
    const error = new Error('apt index unavailable')
    apt.run.mockImplementation((command, args) => {
      if (command === 'sudo' && args.includes('apt-get')) throw error
    })
    const install = vi.fn<(args: string[]) => Promise<void>>()
    await expect(executeCiCommand(['exec', 'playwright', 'install-deps', 'chromium'], install, undefined, apt.check)).rejects.toBe(error)
    expect(install).not.toHaveBeenCalled()
  })

  it('skips non-Ubuntu systems and rejects an invalid release codename before any system command', () => {
    const apt = fixture()
    apt.files.set('/etc/os-release', 'ID=debian\nVERSION_CODENAME=trixie\n')
    apt.check()
    expect(apt.run).not.toHaveBeenCalled()
    apt.files.set('/etc/os-release', 'ID=ubuntu\nVERSION_CODENAME=../../other\n')
    expect(() => apt.check()).toThrow('VERSION_CODENAME')
    expect(apt.run).not.toHaveBeenCalled()
  })

  it('rechecks sources and refreshes indexes after Unable to locate package before retrying successfully', async () => {
    const apt = fixture({ '/etc/apt/sources.list.d/ubuntu.sources': officialSource })
    const run = vi.fn<(args: string[]) => Promise<void>>()
      .mockImplementationOnce(async () => {
        apt.files.delete('/etc/apt/sources.list.d/ubuntu.sources')
        throw new Error('E: Unable to locate package fonts-unifont\nInstallation process exited with code: 100')
      })
      .mockResolvedValue(undefined)
    const wait = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined)
    await executeCiCommand(['exec', 'playwright', 'install-deps', 'chromium'], run, wait, apt.check)
    expect(run).toHaveBeenCalledTimes(2)
    expect(apt.run.mock.calls.filter(([, args]) => args.includes('apt-get'))).toHaveLength(1)
    expect(apt.run.mock.calls.some(([, args]) => args.includes('tee'))).toBe(true)
    expect(apt.run.mock.invocationCallOrder.at(-1)).toBeLessThan(run.mock.invocationCallOrder[1]!)
  })
})

describe('Playwright installation recovery', () => {
  const installs = [
    ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
    ['exec', 'playwright', 'install-deps', 'chromium'],
  ]

  const preflight = vi.fn<(refresh?: boolean) => void>()

  it('detects missing packages across streamed process output and refreshes existing sources before the next attempt', async () => {
    const spawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
      queueMicrotask(() => {
        if (spawn.mock.calls.length === 1) {
          child.stdout.write('E: Unable to loc')
          child.stdout.write('ate package fonts-unifont\n')
          child.stderr.write('Installation process exited with code: 100\n')
          child.emit('close', 1)
        } else child.emit('close', 0)
      })
      return child
    })
    vi.doMock('cross-spawn', () => ({ default: spawn }))
    const wait = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined)
    const preflight = vi.fn<(refresh?: boolean) => void>()
    try {
      await executeCiCommand(installs[0]!, undefined, wait, preflight)
      expect(spawn).toHaveBeenCalledTimes(2)
      expect(preflight.mock.calls).toEqual([[], [true]])
      expect(preflight.mock.invocationCallOrder[1]).toBeLessThan(spawn.mock.invocationCallOrder[1]!)
      expect(wait.mock.calls).toEqual([[10_000]])
    } finally { vi.doUnmock('cross-spawn') }
  })

  it.each(installs)('recovers dependency and network failures for %j with bounded waits', async (...args) => {
    const run = vi.fn<(args: string[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('Installation process exited with code: 100'))
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValue(undefined)
    const wait = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined)
    await executeCiCommand(args, run, wait, preflight)
    expect(run.mock.calls).toEqual([[args], [args], [args]])
    expect(wait.mock.calls).toEqual([[10_000], [10_000]])
  })

  it.each(installs)('propagates the third failure for %j without another wait', async (...args) => {
    const error = new Error('ECONNRESET')
    const run = vi.fn<(args: string[]) => Promise<void>>().mockRejectedValue(error)
    const wait = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined)
    await expect(executeCiCommand(args, run, wait, preflight)).rejects.toBe(error)
    expect(run).toHaveBeenCalledTimes(3)
    expect(wait.mock.calls).toEqual([[10_000], [10_000]])
  })

  it('runs successful installs once and never retries failed tests', async () => {
    const wait = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined)
    const install = vi.fn<(args: string[]) => Promise<void>>().mockResolvedValue(undefined)
    await executeCiCommand(installs[0]!, install, wait, preflight)
    expect(install).toHaveBeenCalledTimes(1)
    const error = new Error('test failed')
    const run = vi.fn<(args: string[]) => Promise<void>>().mockRejectedValue(error)
    await expect(executeCiCommand(['test:e2e'], run, wait, preflight)).rejects.toBe(error)
    expect(run).toHaveBeenCalledTimes(1)
    expect(wait).not.toHaveBeenCalled()
  })
})

describe('the final verify result', () => {
  it('requires the isolated outpatient smoke and release artifacts gate on full CI plans and preserves smoke server log on failure', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8')
    expect(workflow).toMatch(/offline-smoke:[\s\S]+?unshare --net/)
    const offlineJob = workflow.slice(workflow.indexOf('\n  offline-smoke:'), workflow.indexOf('\n  release-artifacts:'))
    expect(offlineJob).toMatch(/env:[\s\S]+?CI: 'true'[\s\S]+?pnpm_config_enable_global_virtual_store: 'false'/)
    expect(offlineJob).toContain('PATH="$3" HOME="$4" CI="$5" PNPM_HOME="$6"')
    expect(offlineJob).toContain('pnpm_config_enable_global_virtual_store="$7" pnpm_config_verify_deps_before_run=error')
    expect(offlineJob).toContain('"$PATH" "$HOME" "$CI" "$PNPM_HOME" "$pnpm_config_enable_global_virtual_store"')
    const releaseJob = workflow.slice(workflow.indexOf('\n  release-artifacts:'), workflow.indexOf('\n  verify:'))
    expect(releaseJob).toContain("if: needs.plan.outputs.release_artifacts == 'true'")
    expect(releaseJob).toContain('pnpm exec turbo run build --filter=@clinmesh/server')
    expect(releaseJob).toContain('pnpm verify:release-artifacts')
    const smoke = readFileSync('scripts/ci/offline-outpatient-smoke.sh', 'utf8')
    expect(smoke).toContain('export pnpm_config_verify_deps_before_run=error')
    expect(workflow).toMatch(/if: failure\(\)[\s\S]+?actions\/upload-artifact@v4[\s\S]+?path: .*offline-smoke\/server\.log/)
    const complete = {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' }, 'unit-server': { result: 'success' },
      unit: { result: 'success' }, browser: { result: 'success' }, e2e: { result: 'success' },
    }
    expect(() => verifyResults(createCiPlan('push'), {
      ...complete, 'offline-smoke': { result: 'success' }, 'release-artifacts': { result: 'success' },
    })).not.toThrow()
    expect(() => verifyResults(createCiPlan('push'), {
      ...complete, 'boot-matrix': { result: 'skipped' }, 'offline-smoke': { result: 'success' }, 'release-artifacts': { result: 'success' },
    })).toThrow('boot-matrix')
    expect(() => verifyResults(createCiPlan('push'), {
      ...complete, 'acceptance-cases': { result: 'skipped' }, 'offline-smoke': { result: 'success' }, 'release-artifacts': { result: 'success' },
    })).toThrow('acceptance-cases')
    expect(() => verifyResults(createCiPlan('push'), {
      ...complete, 'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'success' },
    })).toThrow('offline-smoke')
    expect(() => verifyResults(createCiPlan('push'), {
      ...complete, 'offline-smoke': { result: 'success' }, 'release-artifacts': { result: 'skipped' },
    })).toThrow('release-artifacts')
    const docs = createCiPlan('pull_request', [{ status: 'M', path: 'README.md' }])
    expect(() => verifyResults(docs, {
      ...complete, 'boot-matrix': { result: 'success' }, 'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
    })).not.toThrow()
    expect(() => verifyResults(docs, {
      ...complete, 'boot-matrix': { result: 'skipped' }, 'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
    })).toThrow('boot-matrix')
    expect(() => verifyResults(docs, {
      ...complete, 'acceptance-cases': { result: 'skipped' }, 'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
    })).toThrow('acceptance-cases')
  })

  it('fails if an expected test stage was skipped', () => {
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' },
      'offline-smoke': { result: 'success' }, 'release-artifacts': { result: 'success' },
      'unit-server': { result: 'success' },
      unit: { result: 'skipped' }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' },
      'offline-smoke': { result: 'success' }, 'release-artifacts': { result: 'success' },
      'unit-server': { result: 'skipped' },
      unit: { result: 'success' }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
    const frontendPlan = createCiPlan('pull_request', [{ status: 'M', path: 'packages/ui/src/components/input.tsx' }])
    expect(() => verifyResults(frontendPlan, {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'skipped' },
      'acceptance-cases': { result: 'success' }, 'offline-smoke': { result: 'skipped' },
      'unit-server': { result: 'skipped' },
      unit: { result: 'success' }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow('boot-matrix')
  })

  it.each(['failure', 'cancelled', 'neutral', 'unknown'])('rejects an expected stage with result %s', result => {
    expect(() => verifyResults(createCiPlan('push'), {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' },
      'offline-smoke': { result: 'success' }, 'release-artifacts': { result: 'success' },
      'unit-server': { result: 'success' },
      unit: { result }, browser: { result: 'success' }, e2e: { result: 'success' },
    })).toThrow()
  })

  it('allows only the explicitly unneeded groups to be skipped', () => {
    const docsPlan = createCiPlan('pull_request', [{ status: 'M', path: 'README.md' }])
    expect(() => verifyResults(docsPlan, {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' },
      'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
      'unit-server': { result: 'skipped' }, unit: { result: 'skipped' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).not.toThrow()
    expect(() => verifyResults(docsPlan, {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'skipped' },
      'acceptance-cases': { result: 'success' },
      'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
      'unit-server': { result: 'skipped' }, unit: { result: 'skipped' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).toThrow('boot-matrix')
    expect(() => verifyResults(docsPlan, { plan: { result: 'success' }, checks: { result: 'success' } })).toThrow()

    const miragePlan = createCiPlan('pull_request', [{ status: 'M', path: 'packages/agent-mirage/src/vfs.ts' }])
    expect(() => verifyResults(miragePlan, {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' },
      'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
      'unit-server': { result: 'success' }, unit: { result: 'success' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).not.toThrow()
    expect(() => verifyResults(miragePlan, {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' },
      'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
      'unit-server': { result: 'skipped' }, unit: { result: 'success' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).toThrow()
    expect(() => verifyResults(miragePlan, {
      plan: { result: 'success' }, checks: { result: 'success' }, 'boot-matrix': { result: 'skipped' },
      'acceptance-cases': { result: 'success' }, 'offline-smoke': { result: 'skipped' },
      'unit-server': { result: 'success' }, unit: { result: 'success' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    })).toThrow('boot-matrix')
  })
})

describe('服务端单测分片', () => {
  const paths = [
    'tests/acceptance-case-runner.test.ts', 'tests/inpatient-surgery-http.test.ts',
    'tests/new-c.spec.ts', 'tests/new-b.spec.ts', 'tests/new-a.spec.ts',
  ]

  it('按耗时优先分配，输入顺序和同权重文件不影响结果', () => {
    const shards = planServerShards(paths, 2)
    expect(planServerShards([...paths].reverse(), 2)).toEqual(shards)
    expect(shards.map(shard => shard.files)).toEqual([
      [paths[0]], [paths[1], paths[4], paths[3], paths[2]],
    ])
  })

  it('每个文件恰好出现一次，未收录的新文件也有正权重', () => {
    const shards = planServerShards(paths, 4)
    expect(shards.flatMap(shard => shard.files).sort()).toEqual([...paths].sort())
    expect(shards.every(shard => shard.seconds > 0)).toBe(true)
    expect(planServerShards(['new.test.ts'], 1)[0]?.seconds).toBeGreaterThan(0)
  })
})
