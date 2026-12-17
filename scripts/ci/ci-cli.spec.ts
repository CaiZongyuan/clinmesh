import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const entry = fileURLToPath(new URL('./ci.ts', import.meta.url))
const directories: string[] = []
const serverTest = 'apps/server/tests/example.test.ts'
const secondServerTest = 'apps/server/tests/second.test.ts'
const browserTest = 'apps/web/src/shell/example.browser.test.ts'
const e2eTest = 'apps/web/e2e/example.spec.ts'

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })))
})

function sandbox() {
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-ci-cli-'))
  directories.push(directory)
  const configuration = join(directory, 'gitconfig')
  writeFileSync(configuration, '')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: configuration, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Synthetic CI', GIT_AUTHOR_EMAIL: 'synthetic-ci@example.test',
    GIT_COMMITTER_NAME: 'Synthetic CI', GIT_COMMITTER_EMAIL: 'synthetic-ci@example.test',
    GITHUB_EVENT_NAME: '', GITHUB_SHA: '', GITHUB_EVENT_PATH: '', GITHUB_OUTPUT: '', CI_PLAN: '', CI_RESULTS: '',
    CI_SUCCESS_DIR: '', CI_PLAYWRIGHT_CACHE_HIT: '', PLAYWRIGHT_BROWSERS_PATH: '',
    GITHUB_STEP_SUMMARY: '', GITHUB_REPOSITORY: '', GITHUB_SERVER_URL: '', GITHUB_RUN_ID: '',
    GITHUB_RUN_ATTEMPT: '', RUNNER_OS: '', RUNNER_ARCH: '', ImageOS: '', ImageVersion: '' }
  const git = (args: string[], cwd = directory) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const write = (path: string, value: string) => {
    const target = join(directory, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, value)
  }
  return { directory, env, git, write }
}

function pullRequest(commits: Array<Record<string, string>>, baseline: Record<string, string> = {}) {
  const fixture = sandbox()
  const { directory, env, git, write } = fixture
  git(['init', '--initial-branch=main'])
  write('README.md', '# Synthetic baseline\n')
  for (const path of [serverTest, secondServerTest, browserTest, e2eTest]) {
    write(path, "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n")
  }
  for (const [path, value] of Object.entries(baseline)) write(path, value)
  git(['add', '.'])
  git(['commit', '-m', 'synthetic baseline'])
  const base = git(['rev-parse', 'HEAD'])
  git(['switch', '-c', 'synthetic-pr'])
  for (const [index, files] of commits.entries()) {
    for (const [path, value] of Object.entries(files)) write(path, value)
    git(['add', '.'])
    git(['commit', '--allow-empty', '-m', `synthetic change ${index}`])
  }
  const head = git(['rev-parse', 'HEAD'])
  git(['switch', 'main'])
  git(['merge', '--no-ff', 'synthetic-pr', '-m', 'synthetic candidate merge'])
  const merge = git(['rev-parse', 'HEAD'])
  const event = { number: 1, pull_request: { number: 1, base: { sha: base }, head: { sha: head } } }
  const eventPath = join(directory, 'event.json')
  const outputPath = join(directory, 'output.txt')
  writeFileSync(eventPath, JSON.stringify(event))
  return { ...fixture, base, head, merge, eventPath, outputPath, event,
    env: { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: merge, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath } }
}

async function run(cwd: string, args: string[], env: NodeJS.ProcessEnv, script = entry) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [script, ...args], { cwd, env }, (error, stdout, stderr) => {
      if (!error) resolve({ code: 0, stdout, stderr })
      else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr })
      else reject(error)
    })
  })
}

function readPlan(result: Awaited<ReturnType<typeof run>>): unknown {
  expect(result.code).toBe(0)
  expect(result.stdout.trim()).not.toBe('')
  return JSON.parse(result.stdout)
}

function commands() {
  const fixture = sandbox()
  for (const directory of ['apps/server', 'apps/web', 'apps/cli', 'apps/docs',
    'packages/contracts', 'packages/core', 'packages/data-foundation', 'packages/agent-mirage',
    'packages/ontology', 'packages/ui']) {
    mkdirSync(join(fixture.directory, directory), { recursive: true })
  }
  for (const path of [serverTest, browserTest, e2eTest]) fixture.write(path, '// synthetic test entry\n')
  return withPnpm(fixture)
}

function withPnpm<T extends ReturnType<typeof sandbox>>(fixture: T) {
  const log = join(fixture.directory, 'commands.jsonl')
  const binary = join(fixture.directory, 'bin', 'pnpm')
  fixture.write('bin/pnpm', `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(process.env.CI_TEST_COMMAND_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')
if (process.env.CI_TEST_FAIL_ON && args.includes(process.env.CI_TEST_FAIL_ON)) process.exit(23)
`)
  chmodSync(binary, 0o755)
  if (process.platform === 'win32') fixture.write('bin/pnpm.cmd', `@"${process.execPath}" "${binary}" %*\r\n`)
  for (const command of ['sudo', 'curl']) {
    fixture.write(`bin/${command}`, '#!/usr/bin/env node\nprocess.stdin.resume()\n')
    chmodSync(join(fixture.directory, 'bin', command), 0o755)
  }
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
  return { ...fixture, env: { ...fixture.env,
    [pathKey]: `${dirname(binary)}${delimiter}${process.env[pathKey] ?? ''}`,
    CI_TEST_COMMAND_LOG: log },
    calls: (): Array<{ args: string[]; cwd: string }> => existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] }
}

const fullPlan = { mode: 'full', tests: [], docs: true, docsPortal: true, reason: 'synthetic full verification' }
const testsPlan = { mode: 'tests', tests: [serverTest, browserTest, e2eTest], docs: false, docsPortal: false, reason: 'synthetic existing tests' }

describe('CI CLI with a real candidate merge', { timeout: 20_000 }, () => {
  it('prints the documentation plan and matching required-stage outputs', async () => {
    const fixture = pullRequest([{ 'README.md': '# Updated synthetic documentation\n' }])
    const result = await run(fixture.directory, ['plan'], fixture.env)
    const plan = readPlan(result)
    expect(plan).toMatchObject({ mode: 'docs', tests: [], docs: true, reason: expect.any(String) })
    const outputs = Object.fromEntries(readFileSync(fixture.outputPath, 'utf8').trim().split('\n').map(line => {
      const equals = line.indexOf('=')
      return [line.slice(0, equals), line.slice(equals + 1)]
    }))
    expect(JSON.parse(outputs.selection!)).toEqual(plan)
    expect(outputs).toMatchObject({
      checks: 'true', boot_matrix: 'true', unit_server: 'false', unit: 'false', browser: 'false', e2e: 'false',
      unit_server_shards: '["1/1"]', unit_shards: '["1/1"]', browser_shards: '["1/1"]', e2e_shards: '["1/1"]',
    })
  })

  it('runs every group with expanded shards for engineering skill configuration mixed with ordinary documentation', async () => {
    const fixture = pullRequest([{
      'docs/engineering/agents/issue-tracker.md': '# Updated engineering skill configuration\n',
      'README.md': '# Updated ordinary documentation\n',
    }], { 'docs/engineering/agents/issue-tracker.md': '# Existing engineering skill configuration\n' })

    expect(readPlan(await run(fixture.directory, ['plan'], fixture.env))).toMatchObject({ mode: 'full', tests: [], docs: true })
    const outputs = readFileSync(fixture.outputPath, 'utf8')
    for (const stage of ['checks', 'boot_matrix', 'unit_server', 'unit', 'browser', 'e2e']) expect(outputs).toContain(`${stage}=true\n`)
    expect(outputs).toContain('unit_server_shards=["1/4","2/4","3/4","4/4"]\n')
    expect(outputs).toContain('unit_shards=["1/4","2/4","3/4","4/4"]\n')
    expect(outputs).toContain('browser_shards=["1/2","2/2"]\n')
    expect(outputs).toContain('e2e_shards=["1/13","2/13","3/13","4/13","5/13","6/13","7/13","8/13","9/13","10/13","11/13","12/13","13/13"]\n')
  })

  it('selects all test changes across the PR rather than only its last commit', async () => {
    const fixture = pullRequest([
      { [serverTest]: '// changed by the first PR commit\n' },
      { [secondServerTest]: '// changed by the second PR commit\n', 'README.md': '# Documentation updated too\n' },
    ])
    const plan = readPlan(await run(fixture.directory, ['plan'], fixture.env))
    expect(plan).toMatchObject({ mode: 'tests', tests: [serverTest, secondServerTest], docs: true })
  })

  it('plans backend-packages changes for data-foundation without unrelated E2E shards', async () => {
    const fixture = pullRequest([
      { 'packages/data-foundation/src/catalog.ts': 'export const catalog = 2\n' },
    ], { 'packages/data-foundation/src/catalog.ts': 'export const catalog = 1\n' })
    const plan = readPlan(await run(fixture.directory, ['plan'], fixture.env))
    expect(plan).toMatchObject({
      mode: 'backend-packages',
      packages: ['@clinmesh/data-foundation'],
      docs: true,
      docsPortal: false,
    })
    const outputs = readFileSync(fixture.outputPath, 'utf8')
    expect(outputs).toContain('checks=true\n')
    expect(outputs).toContain('boot_matrix=true\n')
    expect(outputs).toContain('unit_server=true\n')
    expect(outputs).toContain('unit=true\n')
    expect(outputs).toContain('browser=false\n')
    expect(outputs).toContain('e2e=true\n')
    expect(outputs).toContain('unit_server_shards=["1/4","2/4","3/4","4/4"]\n')
    expect(outputs).toContain('e2e_shards=["1/1"]\n')
  })

  it('plans docsPortal: false for pure business PRs and docsPortal: true when touching docs portal dependency paths', async () => {
    const serverOnly = pullRequest([
      { 'apps/server/src/runtime.ts': 'export const runtime = 2\n' },
    ], { 'apps/server/src/runtime.ts': 'export const runtime = 1\n' })
    expect(readPlan(await run(serverOnly.directory, ['plan'], serverOnly.env)))
      .toMatchObject({ mode: 'full', tests: [], docs: true, docsPortal: false })

    const inpatientOnly = pullRequest([
      { 'apps/web/src/features/inpatient/ward-board.tsx': 'export const board = 2\n' },
    ], { 'apps/web/src/features/inpatient/ward-board.tsx': 'export const board = 1\n' })
    expect(readPlan(await run(inpatientOnly.directory, ['plan'], inpatientOnly.env)))
      .toMatchObject({ mode: 'frontend', tests: [], docs: true, docsPortal: false })

    const contractsOps = pullRequest([
      { 'packages/contracts/src/his-operations.ts': 'export const ops = 2\n' },
    ], { 'packages/contracts/src/his-operations.ts': 'export const ops = 1\n' })
    expect(readPlan(await run(contractsOps.directory, ['plan'], contractsOps.env)))
      .toMatchObject({ mode: 'full', tests: [], docs: true, docsPortal: true })

    const docsPortalSource = pullRequest([
      { 'apps/docs/src/components/landing-page.tsx': 'export const landing = 2\n' },
    ], { 'apps/docs/src/components/landing-page.tsx': 'export const landing = 1\n' })
    expect(readPlan(await run(docsPortalSource.directory, ['plan'], docsPortalSource.env)))
      .toMatchObject({ mode: 'full', tests: [], docs: true, docsPortal: true })
  })

  it('can plan from the same depth-two checkout used by Actions', async () => {
    const fixture = pullRequest([{ [serverTest]: '// updated synthetic test\n' }])
    const shallow = join(fixture.directory, 'shallow')
    fixture.git(['clone', '--depth', '2', pathToFileURL(fixture.directory).href, shallow])
    expect(fixture.git(['rev-parse', '--is-shallow-repository'], shallow)).toBe('true')
    expect(readPlan(await run(shallow, ['plan'], fixture.env)))
      .toMatchObject({ mode: 'tests', tests: [serverTest], docs: false })
  })

  it.each(['checkout', 'base', 'head'])('falls back to full when the event %s binding does not match', async binding => {
    const fixture = pullRequest([{ 'README.md': '# Changed documentation\n' }])
    const env = { ...fixture.env }
    if (binding === 'checkout') env.GITHUB_SHA = fixture.head
    else {
      if (binding === 'base') fixture.event.pull_request.base.sha = 'a'.repeat(40)
      else fixture.event.pull_request.head.sha = 'a'.repeat(40)
      writeFileSync(fixture.eventPath, JSON.stringify(fixture.event))
    }
    expect(readPlan(await run(fixture.directory, ['plan'], env)))
      .toMatchObject({ mode: 'full', tests: [], docs: true })
  })

  it('falls back to full if the merge parent objects are unavailable', async () => {
    const fixture = pullRequest([{ 'README.md': '# Changed documentation\n' }])
    const shallow = join(fixture.directory, 'depth-one')
    fixture.git(['clone', '--depth', '1', pathToFileURL(fixture.directory).href, shallow])
    expect(readPlan(await run(shallow, ['plan'], fixture.env)))
      .toMatchObject({ mode: 'full', tests: [], docs: true })
  })

  it('keeps main push full even when the candidate diff contains only documentation', async () => {
    const fixture = pullRequest([{ 'README.md': '# Changed documentation\n' }])
    const pushOutput = join(fixture.directory, 'push-plan-output.txt')
    expect(readPlan(await run(fixture.directory, ['plan'], {
      ...fixture.env, GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: pushOutput,
    }))).toMatchObject({ mode: 'full', tests: [], docs: true })
    expect(readFileSync(pushOutput, 'utf8')).toContain('release_artifacts=true\n')

    const docsOutput = join(fixture.directory, 'docs-plan-output.txt')
    expect(readPlan(await run(fixture.directory, ['plan'], {
      ...fixture.env, GITHUB_OUTPUT: docsOutput,
    }))).toMatchObject({ mode: 'docs' })
    expect(readFileSync(docsOutput, 'utf8')).toContain('release_artifacts=false\n')
  })

  it('falls back to full when the PR event cannot be read', async () => {
    const fixture = pullRequest([{ 'README.md': '# Changed documentation\n' }])
    expect(readPlan(await run(fixture.directory, ['plan'], { ...fixture.env, GITHUB_EVENT_PATH: join(fixture.directory, 'absent.json') })))
      .toMatchObject({ mode: 'full', tests: [], docs: true })
  })

  it('falls back to full for a candidate with no content changes', async () => {
    const fixture = pullRequest([{}])
    expect(readPlan(await run(fixture.directory, ['plan'], fixture.env))).toMatchObject({ mode: 'full' })
  })

  it('keeps an exported test helper out of the independent-test path', async () => {
    const fixture = pullRequest([{ [serverTest]: 'export const sharedTestValue = 1\n' }])
    expect(readPlan(await run(fixture.directory, ['plan'], fixture.env)))
      .toMatchObject({ mode: 'full', reason: '测试入口被共享或无法证明独立' })
  })

  it('keeps a test entry imported by another file out of the independent-test path', async () => {
    const fixture = pullRequest([{ [serverTest]: '// changed shared test\n' }], {
      'apps/server/shared.ts': "import './tests/example.test.ts'\n",
    })
    expect(readPlan(await run(fixture.directory, ['plan'], fixture.env)))
      .toMatchObject({ mode: 'full', reason: '测试入口被共享或无法证明独立' })
  })

  it('runs the planner, playwright-version, and final gate without installed dependencies', async () => {
    const fixture = pullRequest([{ 'README.md': '# Documentation only\n' }])
    const script = join(fixture.directory, 'ci.ts')
    copyFileSync(entry, script)
    fixture.write('package.json', '{"type":"module","devDependencies":{"@playwright/test":"1.63.0"}}\n')
    const pwOutput = join(fixture.directory, 'pw-version.txt')
    const pwRes = await run(fixture.directory, ['playwright-version'], { ...fixture.env, GITHUB_OUTPUT: pwOutput }, script)
    expect(pwRes.code).toBe(0)
    expect(pwRes.stdout.trim()).toBe('1.63.0')
    expect(readFileSync(pwOutput, 'utf8')).toContain('version=1.63.0\n')

    const plan = readPlan(await run(fixture.directory, ['plan'], fixture.env, script))
    const results = { plan: { result: 'success' }, checks: { result: 'success' },
      'boot-matrix': { result: 'success' },
      'acceptance-cases': { result: 'success' },
      'unit-server': { result: 'skipped' }, unit: { result: 'skipped' },
      browser: { result: 'skipped' }, e2e: { result: 'skipped' },
      'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' } }
    expect((await run(fixture.directory, ['verify'], {
      ...fixture.env, CI_PLAN: JSON.stringify(plan), CI_RESULTS: JSON.stringify(results),
    }, script)).code).toBe(0)
    expect((await run(fixture.directory, ['verify'], {
      ...fixture.env, CI_PLAN: JSON.stringify(plan), CI_RESULTS: JSON.stringify({ ...results, 'boot-matrix': { result: 'skipped' } }),
    }, script)).code).not.toBe(0)
    expect((await run(fixture.directory, ['verify'], {
      ...fixture.env, CI_PLAN: JSON.stringify(plan), CI_RESULTS: JSON.stringify({ ...results, 'acceptance-cases': { result: 'skipped' } }),
    }, script)).code).not.toBe(0)
    expect(existsSync(join(fixture.directory, 'node_modules'))).toBe(false)
  })
})

describe('CI command execution boundary', () => {
  it.each(['false', 'true'])('installs Playwright without a CI plan with cache hit %s', async cacheHit => {
    const fixture = commands()
    const cacheDirectory = join(fixture.directory, 'ms-playwright')
    mkdirSync(join(cacheDirectory, 'chromium-1234'), { recursive: true })
    const result = await run(fixture.directory, ['install-playwright'], {
      ...fixture.env, CI_PLAYWRIGHT_CACHE_HIT: cacheHit, PLAYWRIGHT_BROWSERS_PATH: cacheDirectory,
    })
    expect(result.code).toBe(0)
    expect(fixture.calls().map(call => call.args)).toEqual([
      cacheHit === 'true'
        ? ['exec', 'playwright', 'install-deps', 'chromium']
        : ['exec', 'playwright', 'install', '--with-deps', 'chromium'],
    ])
  })

  it('does not run obsolete DSH style preparation for execution runners', async () => {
    const fixture = commands()
    expect((await run(fixture.directory, ['prepare'], {
      ...fixture.env, CI_PLAN: JSON.stringify(fullPlan),
    })).code).toBe(0)
    expect(fixture.calls()).toEqual([])
  })

  it('does not prepare UI artifacts for a documentation-only runner', async () => {
    const fixture = commands()
    expect((await run(fixture.directory, ['prepare'], {
      ...fixture.env, CI_PLAN: JSON.stringify({ mode: 'docs', tests: [], docs: true, docsPortal: true, reason: 'documentation' }),
    })).code).toBe(0)
    expect(fixture.calls()).toEqual([])
  })

  it('keeps a documentation-only stage limited to documentation checks', async () => {
    const fixture = commands()
    const plan = { mode: 'docs', tests: [], docs: true, docsPortal: true, reason: 'synthetic documentation only' }
    expect((await run(fixture.directory, ['run', 'checks'], { ...fixture.env, CI_PLAN: JSON.stringify(plan) })).code).toBe(0)
    const scripts = fixture.calls().map(call => call.args[0])
    expect(scripts.length).toBeGreaterThan(0)
    expect(scripts.every(script => ['doc-sync', 'verify:docs', 'verify:agent-notes', 'docs:check', 'docs:build'].includes(script!))).toBe(true)
    expect(scripts.includes('doc-sync') || scripts.includes('verify:docs') && scripts.includes('docs:check')).toBe(true)
  })

  it('propagates a failed command and stops the remaining checks', async () => {
    const fixture = commands()
    const result = await run(fixture.directory, ['run', 'checks'], {
      ...fixture.env, CI_PLAN: JSON.stringify(fullPlan), CI_TEST_FAIL_ON: 'typecheck',
    })
    expect(result.code).not.toBe(0)
    expect(fixture.calls().map(call => call.args)).toEqual([['verify:boundaries'], ['typecheck']])
  })

  it('executes the existing full checks, including the short budget gate', async () => {
    const fixture = commands()
    expect((await run(fixture.directory, ['run', 'checks'], { ...fixture.env, CI_PLAN: JSON.stringify(fullPlan) })).code).toBe(0)
    expect(fixture.calls().map(call => call.args)).toEqual([
      ['verify:boundaries'], ['typecheck'], ['lint'], ['lint:ui-consistency'], ['perf:ci'], ['--filter', '@clinmesh/server', 'guidelines:anchors', '--check'], ['doc-sync'], ['build'], ['verify:prod-artifacts'],
    ])
  })

  it('skips docs/ontology builds and docs unit tests via CLI when docsPortal is false', async () => {
    const businessFullPlan = { ...fullPlan, docsPortal: false }
    const checksFixture = commands()
    expect((await run(checksFixture.directory, ['run', 'checks'], {
      ...checksFixture.env, CI_PLAN: JSON.stringify(businessFullPlan),
    })).code).toBe(0)
    expect(checksFixture.calls().map(call => call.args)).toEqual([
      ['verify:boundaries'], ['typecheck'], ['lint'], ['lint:ui-consistency'], ['perf:ci'], ['--filter', '@clinmesh/server', 'guidelines:anchors', '--check'], ['doc-sync'],
      ['exec', 'turbo', 'run', 'build', '--filter=!@clinmesh/docs', '--filter=!@clinmesh/ontology'],
      ['verify:prod-artifacts'],
    ])

    const unitFixture = commands()
    expect((await run(unitFixture.directory, ['run', 'unit', '1/4'], {
      ...unitFixture.env, CI_PLAN: JSON.stringify(businessFullPlan),
    })).code).toBe(0)
    expect(unitFixture.calls().map(call => call.args)).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=!@clinmesh/server', '--filter=!@clinmesh/agent-mirage', '--filter=!@clinmesh/ontology', '--filter=!@clinmesh/docs', '--', '--maxWorkers=1', '--shard=1/4'],
      ['test:scripts:core', '--maxWorkers=1', '--shard=1/4'],
    ])

    const frontendBusinessPlan = { mode: 'frontend', tests: [], docs: true, docsPortal: false, reason: 'synthetic inpatient frontend' }
    const frontendUnitFixture = commands()
    expect((await run(frontendUnitFixture.directory, ['run', 'unit', '1/4'], {
      ...frontendUnitFixture.env, CI_PLAN: JSON.stringify(frontendBusinessPlan),
    })).code).toBe(0)
    expect(frontendUnitFixture.calls().map(call => call.args)).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--', '--maxWorkers=1', '--shard=1/4'],
    ])

    const frontendDocsPlan = { mode: 'frontend', tests: [], docs: true, docsPortal: true, reason: 'synthetic ui frontend' }
    const frontendDocsShard1 = commands()
    expect((await run(frontendDocsShard1.directory, ['run', 'unit', '1/4'], {
      ...frontendDocsShard1.env, CI_PLAN: JSON.stringify(frontendDocsPlan),
    })).code).toBe(0)
    expect(frontendDocsShard1.calls().map(call => call.args)).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=@clinmesh/ui', '--filter=@clinmesh/web', '--filter=@clinmesh/docs', '--', '--maxWorkers=1', '--shard=1/4'],
      ['test:scripts:docs', '--maxWorkers=1'],
    ])

    const backendDocsPlan = {
      mode: 'backend-packages',
      tests: [],
      packages: ['@clinmesh/agent-mirage'],
      docs: true,
      docsPortal: true,
      reason: 'synthetic agent-mirage with docs',
    }
    const backendDocsUnitFixture = commands()
    expect((await run(backendDocsUnitFixture.directory, ['run', 'unit'], {
      ...backendDocsUnitFixture.env, CI_PLAN: JSON.stringify(backendDocsPlan),
    })).code).toBe(0)
    expect(backendDocsUnitFixture.calls().map(call => call.args)).toEqual([
      ['exec', 'turbo', 'run', 'test', '--concurrency=2', '--filter=@clinmesh/agent-mirage', '--filter=@clinmesh/docs'],
      ['test:scripts:docs'],
    ])
  })

  it('rejects a CI plan missing docsPortal or disabling docsPortal in docs mode', async () => {
    const fixture = commands()
    const missingField = { mode: 'full', tests: [], docs: true, reason: 'legacy plan without docsPortal' }
    const invalidDocsMode = { mode: 'docs', tests: [], docs: true, docsPortal: false, reason: 'invalid docs plan' }
    for (const plan of [missingField, invalidDocsMode]) {
      const result = await run(fixture.directory, ['run', 'checks'], {
        ...fixture.env, CI_PLAN: JSON.stringify(plan),
      })
      expect(result.code).not.toBe(0)
      expect(fixture.calls()).toEqual([])
    }
  })

  it.each([
    { stage: 'boot-matrix', shard: '1/1', expected: [['test:boot-matrix']] },
    { stage: 'unit-server', shard: '3/4', expected: [['exec', 'turbo', 'run', 'test', '--filter=@clinmesh/server', '--', '--shard=3/4']] },
    { stage: 'unit', shard: '2/4', expected: [['exec', 'turbo', 'run', 'test', '--concurrency=1', '--filter=!@clinmesh/server', '--filter=!@clinmesh/agent-mirage', '--filter=!@clinmesh/ontology', '--', '--maxWorkers=1', '--shard=2/4'], ['test:scripts', '--maxWorkers=1', '--shard=2/4']] },
    { stage: 'browser', shard: '1/2', expected: [['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:browser', '--shard=1/2']] },
    { stage: 'browser', shard: '2/2', expected: [['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:browser', '--shard=2/2']] },
    { stage: 'e2e', shard: '1/13', expected: [['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--shard=1/12', '--grep-invert=@dedicated-e2e']] },
    { stage: 'e2e', shard: '12/13', expected: [['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--shard=12/12', '--grep-invert=@dedicated-e2e']] },
    { stage: 'e2e', shard: '13/13', expected: [['exec', 'playwright', 'install', '--with-deps', 'chromium'],
      ['test:e2e', '--grep=@dedicated-e2e']] },
  ])('runs complete $stage shard $shard on its own runner', async ({ stage, shard, expected }) => {
    const fixture = commands()
    expect((await run(fixture.directory, ['run', stage, shard], { ...fixture.env, CI_PLAN: JSON.stringify(fullPlan) })).code).toBe(0)
    expect(fixture.calls().map(call => call.args)).toEqual(expected)
  })

  it('skips Chromium download and runs install-deps when Playwright cache hits with a populated directory', async () => {
    const fixture = commands()
    const pwCache = join(fixture.directory, 'ms-playwright')
    mkdirSync(join(pwCache, 'chromium-1234'), { recursive: true })
    const result = await run(fixture.directory, ['run', 'browser', '1/2'], {
      ...fixture.env,
      CI_PLAN: JSON.stringify(fullPlan),
      CI_PLAYWRIGHT_CACHE_HIT: 'true',
      PLAYWRIGHT_BROWSERS_PATH: pwCache,
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Playwright Chromium 缓存命中')
    expect(fixture.calls().map(call => call.args)).toEqual([
      ['exec', 'playwright', 'install-deps', 'chromium'],
      ['test:browser', '--shard=1/2'],
    ])
  })

  it.each([
    { shard: '1/13', flag: '--grep-invert=@dedicated-e2e', expected: [['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:e2e', '--shard=1/12', '--grep-invert=@dedicated-e2e']] },
    { shard: '13/13', flag: '--grep=@dedicated-e2e', expected: [['exec', 'playwright', 'install', '--with-deps', 'chromium'], ['test:e2e', '--grep=@dedicated-e2e']] },
  ])('fails the e2e $shard shard when phase $flag fails', async ({ shard, flag, expected }) => {
    const fixture = commands()
    const result = await run(fixture.directory, ['run', 'e2e', shard], {
      ...fixture.env, CI_PLAN: JSON.stringify(fullPlan), CI_TEST_FAIL_ON: flag,
    })
    expect(result.code).not.toBe(0)
    expect(fixture.calls().map(call => call.args)).toEqual(expected)
  })

  it.each([
    { name: 'an unsharded complete unit suite', args: ['run', 'unit'] },
    { name: 'an unsharded complete unit-server suite', args: ['run', 'unit-server'] },
    { name: 'a shard beyond the count', args: ['run', 'unit', '3/2'] },
    { name: 'a malformed shard', args: ['run', 'browser', '1/2;touch injected.txt'] },
    { name: 'an unsharded full end-to-end suite', args: ['run', 'e2e', '1/1'] },
    { name: 'a shard beyond the e2e count', args: ['run', 'e2e', '14/13'] },
  ])('rejects $name before starting any pnpm process', async ({ args }) => {
    const fixture = commands()
    const result = await run(fixture.directory, args, { ...fixture.env, CI_PLAN: JSON.stringify(fullPlan) })
    expect(result.code).not.toBe(0)
    expect(fixture.calls()).toEqual([])
    expect(existsSync(join(fixture.directory, 'injected.txt'))).toBe(false)
  })

  it('selects the whole server unit file through unit-server without passWithNoTests', async () => {
    const fixture = commands()
    fixture.write(serverTest, '// synthetic test entry\n')
    expect((await run(fixture.directory, ['run', 'unit-server'], { ...fixture.env, CI_PLAN: JSON.stringify(testsPlan) })).code).toBe(0)
    const calls = fixture.calls()
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.args).toContain('vitest')
    expect(call.args).toContain('run')
    expect(call.args.some(arg => arg.endsWith('tests/example.test.ts'))).toBe(true)
    expect(call.cwd === join(fixture.directory, 'apps/server')
      || call.args.some(arg => ['@clinmesh/server', './apps/server', 'apps/server', join(fixture.directory, 'apps/server')].includes(arg))).toBe(true)
    expect(call.args.some(arg => arg === '--passWithNoTests' || arg === '--passWithNoTests=true')).toBe(false)
    expect(call.args.some(arg => ['-t', '--testNamePattern', '--grep'].some(flag => arg === flag || arg.startsWith(`${flag}=`)))).toBe(false)
  })

  it('does not turn a selected runner failure into a passing stage', async () => {
    const fixture = commands()
    fixture.write(serverTest, '// synthetic test entry\n')
    const result = await run(fixture.directory, ['run', 'unit-server'], {
      ...fixture.env, CI_PLAN: JSON.stringify(testsPlan), CI_TEST_FAIL_ON: 'vitest',
    })
    expect(result.code).not.toBe(0)
    expect(fixture.calls()).toHaveLength(1)
  })

  it.each([
    { stage: 'browser', project: 'contracts', path: browserTest },
    { stage: 'e2e', project: 'web', path: e2eTest },
  ])('installs Chromium before selecting the complete $stage file', async ({ stage, project, path }) => {
    const fixture = commands()
    fixture.write(path, '// synthetic test entry\n')
    expect((await run(fixture.directory, ['run', stage], { ...fixture.env, CI_PLAN: JSON.stringify(testsPlan) })).code).toBe(0)
    const calls = fixture.calls()
    const install = calls.findIndex(call => call.args.includes('install') && call.args.includes('chromium'))
    const selected = calls.findIndex(call => call.args.includes('playwright') && call.args.includes('test'))
    expect(install).toBeGreaterThanOrEqual(0)
    expect(selected).toBeGreaterThan(install)
    const invocation = calls[selected]!.args
    expect(invocation.join(' ')).toMatch(new RegExp(`--project(?:=| )${project}`))
    expect(invocation.some(arg => arg.replaceAll('\\.', '.').replace(/\$$/, '').endsWith(path))).toBe(true)
    expect(invocation.some(arg => ['-g', '--grep', '--grep-invert'].some(flag => arg === flag || arg.startsWith(`${flag}=`)))).toBe(false)
    expect(invocation).not.toContain('--pass-with-no-tests')
  })

  it.each([
    { name: 'shell text in a path', tests: ['apps/server/tests/example.test.ts;touch injected.txt'] },
    { name: 'parent traversal', tests: ['apps/server/tests/../secret.test.ts'] },
    { name: 'unknown test owner', tests: ['apps/unknown/tests/example.test.ts'] },
    { name: 'empty test selection', tests: [] },
  ])('rejects $name before starting any pnpm process', async ({ tests }) => {
    const fixture = commands()
    const result = await run(fixture.directory, ['run', 'unit'], {
      ...fixture.env, CI_PLAN: JSON.stringify({ ...testsPlan, tests }),
    })
    expect(result.code).not.toBe(0)
    expect(fixture.calls()).toEqual([])
    expect(existsSync(join(fixture.directory, 'injected.txt'))).toBe(false)
  })
})

describe('CI result aggregation through the CLI', () => {
  const unitServerPlan = { ...testsPlan, tests: [serverTest] }
  const passing = {
    plan: { result: 'success' }, checks: { result: 'success' },
    'boot-matrix': { result: 'success' },
    'acceptance-cases': { result: 'success' },
    'unit-server': { result: 'success' }, unit: { result: 'skipped' },
    browser: { result: 'skipped' }, e2e: { result: 'skipped' },
    'offline-smoke': { result: 'skipped' }, 'release-artifacts': { result: 'skipped' },
  }

  it.each(['skipped', 'success'])('accepts an explicitly unneeded group with result %s when required groups passed', async status => {
    const fixture = sandbox()
    expect((await run(fixture.directory, ['verify'], {
      ...fixture.env, CI_PLAN: JSON.stringify(unitServerPlan), CI_RESULTS: JSON.stringify({ ...passing, browser: { result: status } }),
    })).code).toBe(0)
  })

  it.each(['failure', 'cancelled', 'skipped', 'missing', 'unknown'])('rejects a required group with result %s', async status => {
    const fixture = sandbox()
    const results: Record<string, { result: string }> = { ...passing }
    if (status === 'missing') delete results['unit-server']
    else results['unit-server'] = { result: status }
    expect((await run(fixture.directory, ['verify'], {
      ...fixture.env, CI_PLAN: JSON.stringify(unitServerPlan), CI_RESULTS: JSON.stringify(results),
    })).code).not.toBe(0)
  })

  it.each(['plan', 'browser'])('rejects failure in %s even when all selected test groups passed', async group => {
    const fixture = sandbox()
    const results = { ...passing, [group]: { result: 'failure' } }
    expect((await run(fixture.directory, ['verify'], {
      ...fixture.env, CI_PLAN: JSON.stringify(unitServerPlan), CI_RESULTS: JSON.stringify(results),
    })).code).not.toBe(0)
  })
})

describe('CI success reuse through the CLI', { timeout: 20_000 }, () => {
  const sourceChange = { 'apps/server/src/runtime.ts': 'export const runtime = 2\n' }
  const groups = [['checks'], ['unit-server', '1/4'], ['unit', '1/4'], ['browser', '1/2'], ['e2e', '1/13']] as const

  function reusable(commits: Array<Record<string, string>>, baseline: Record<string, string> = {}) {
    const fixture = withPnpm(pullRequest(commits, {
      'apps/server/src/runtime.ts': 'export const runtime = 1\n', 'docs/guide.md': '# 指南\n\n普通说明。\n', ...baseline,
    }))
    const records = sandbox().directory
    return { ...fixture, records: join(records, 'ci-success'), summary: join(records, 'summary.md'), env: { ...fixture.env,
      CI_SUCCESS_DIR: join(records, 'ci-success'), GITHUB_STEP_SUMMARY: join(records, 'summary.md'),
      GITHUB_REPOSITORY: 'synthetic/clinmesh', GITHUB_SERVER_URL: 'https://github.example', GITHUB_RUN_ID: '101',
      GITHUB_RUN_ATTEMPT: '1', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', ImageOS: 'ubuntu24', ImageVersion: '20261101.1' } }
  }

  function output(path: string, name: string): string | undefined {
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8').trim().split('\n').filter(line => line.startsWith(`${name}=`)).at(-1)?.slice(name.length + 1)
  }

  async function plannedEnv(fixture: ReturnType<typeof reusable>, env = fixture.env) {
    return { ...env, CI_PLAN: JSON.stringify(readPlan(await run(fixture.directory, ['plan'], env))) }
  }

  async function key(fixture: ReturnType<typeof reusable>, stage: string, shard?: string, env = fixture.env, preplanned?: NodeJS.ProcessEnv) {
    const outputPath = join(sandbox().directory, 'fingerprint.txt')
    const resolvedEnv = preplanned ?? await plannedEnv(fixture, env)
    const result = await run(fixture.directory, ['fingerprint', stage, ...(shard ? [shard] : [])],
      { ...resolvedEnv, GITHUB_OUTPUT: outputPath })
    expect(result.code, result.stderr).toBe(0)
    return output(outputPath, 'key')
  }

  async function keys(fixture: ReturnType<typeof reusable>) {
    const resolvedEnv = await plannedEnv(fixture)
    return Object.fromEntries(await Promise.all(groups.map(async ([stage, shard]) => [stage, await key(fixture, stage, shard, fixture.env, resolvedEnv)])))
  }

  it('reuses identical candidate content after only the commit history changed', async () => {
    const fixture = reusable([sourceChange])
    const before = await keys(fixture)
    for (const value of Object.values(before)) expect(value).toMatch(/^ci-success-v2-pr1-/)
    const rebuilt = fixture.git(['commit-tree', `${fixture.merge}^{tree}`, '-p', fixture.base, '-p', fixture.head, '-m', 'rebuilt candidate'])
    fixture.git(['reset', '--hard', rebuilt])
    expect(rebuilt).not.toBe(fixture.merge)
    expect(await keys({ ...fixture, env: { ...fixture.env, GITHUB_SHA: rebuilt } })).toEqual(before)
  })

  it('separates records by pull request, shard and runner image', async () => {
    const fixture = reusable([sourceChange])
    const original = await key(fixture, 'unit-server', '1/4')
    expect(await key(fixture, 'unit-server', '2/4')).not.toBe(original)
    expect(await key(fixture, 'unit-server', '1/4', { ...fixture.env, ImageVersion: '20261108.1' })).not.toBe(original)
    writeFileSync(fixture.eventPath, JSON.stringify({ ...fixture.event, number: 2, pull_request: { ...fixture.event.pull_request, number: 2 } }))
    expect(await key(fixture, 'unit-server', '1/4')).toMatch(/^ci-success-v2-pr2-/)
  })

  it('keeps browser fingerprint stable across pure server edits without new Tailwind candidates, and invalidates when Tailwind classes appear', async () => {
    const before = await keys(reusable([{ 'apps/server/src/runtime.ts': 'export const runtime = 2\n' }]))
    const afterPureServer = await keys(reusable([{ 'apps/server/src/runtime.ts': 'export const runtime = 3\n' }]))
    expect(afterPureServer.browser).toBe(before.browser)
    expect(afterPureServer['unit-server']).not.toBe(before['unit-server'])
    expect(afterPureServer.e2e).not.toBe(before.e2e)

    const afterTailwindInServer = await keys(reusable([{ 'apps/server/src/runtime.ts': "export const cls = 'bg-rose-500'\n" }]))
    expect(afterTailwindInServer.browser).not.toBe(before.browser)
  })

  it('reruns checks and unit while reusing unit-server, browser, and e2e when a pure business PR adds a documentation change', async () => {
    const before = await keys(reusable([sourceChange]))
    const after = await keys(reusable([sourceChange, {
      'docs/guide.md': '# 指南\n\n补充一段普通说明。\n', 'docs/new-note.md': '# 新说明\n\n仅有中文正文。\n',
    }]))
    expect(after.checks).not.toBe(before.checks)
    expect(after.unit).not.toBe(before.unit)
    expect({
      'unit-server': after['unit-server'], browser: after.browser, e2e: after.e2e,
    }).toEqual({
      'unit-server': before['unit-server'], browser: before.browser, e2e: before.e2e,
    })
  })

  it('reruns only documentation checks after a subsequent ordinary documentation edit when docsPortal is already active', async () => {
    const initialDocsChange = { 'docs/guide.md': '# 指南\n\n第一版说明。\n' }
    const before = await keys(reusable([sourceChange, initialDocsChange]))
    const after = await keys(reusable([sourceChange, initialDocsChange, {
      'docs/guide.md': '# 指南\n\n补充一段普通说明。\n', 'docs/new-note.md': '# 新说明\n\n仅有中文正文。\n',
    }]))
    expect(after.checks).not.toBe(before.checks)
    expect({
      'unit-server': after['unit-server'], unit: after.unit, browser: after.browser, e2e: after.e2e,
    }).toEqual({
      'unit-server': before['unit-server'], unit: before.unit, browser: before.browser, e2e: before.e2e,
    })
  })

  it('reruns web-facing test groups when documentation adds a Tailwind candidate while reusing unit-server', async () => {
    const before = await keys(reusable([sourceChange]))
    const after = await keys(reusable([sourceChange, { 'docs/guide.md': '# 指南\n\n普通说明 `bg-rose-500`。\n' }]))
    for (const stage of ['checks', 'unit', 'browser', 'e2e']) expect(after[stage]).not.toBe(before[stage])
    expect(after['unit-server']).toBe(before['unit-server'])
  })

  it('reuses other test groups after an exclusive edit to an existing end-to-end test', async () => {
    const body = "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n"
    const before = await keys(reusable([sourceChange]))
    const after = await keys(reusable([sourceChange, { [e2eTest]: `${body}\n` }]))
    expect(after.e2e).not.toBe(before.e2e)
    expect(after.checks).not.toBe(before.checks)
    expect({
      'unit-server': after['unit-server'], unit: after.unit, browser: after.browser,
    }).toEqual({
      'unit-server': before['unit-server'], unit: before.unit, browser: before.browser,
    })
  })

  it('reuses non-server unit, browser, and e2e after an exclusive edit to an existing server test', async () => {
    const body = "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n"
    const before = await keys(reusable([sourceChange]))
    const after = await keys(reusable([sourceChange, { [serverTest]: `${body}\n` }]))
    expect(after['unit-server']).not.toBe(before['unit-server'])
    expect(after.checks).not.toBe(before.checks)
    expect({ unit: after.unit, browser: after.browser, e2e: after.e2e })
      .toEqual({ unit: before.unit, browser: before.browser, e2e: before.e2e })
  })

  it.each([
    { name: 'an added end-to-end test', baseline: {}, change: { 'apps/web/e2e/added.spec.ts': "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n" } },
    { name: 'an exported end-to-end test', baseline: { [e2eTest]: 'export const shared = 1\n' }, change: { [e2eTest]: 'export const shared = 1\n\n' } },
    { name: 'a mainline source change', baseline: { 'packages/core/src/mainline.ts': 'export const mainline = 1\n' }, change: {} },
    { name: 'a referenced end-to-end test', baseline: { 'apps/web/e2e/runner.ts': "import './example.spec.ts'\n" }, change: { [e2eTest]: "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n\n" } },
    { name: 'a shared end-to-end fixture', baseline: { 'apps/web/e2e/fixtures.ts': 'export const fixture = 1\n' }, change: { 'apps/web/e2e/fixtures.ts': 'export const fixture = 1\n\n' } },
    { name: 'a test configuration change', baseline: { 'playwright.config.ts': 'export default {}\n' }, change: { 'playwright.config.ts': 'export default {}\n\n' } },
  ])('reruns every test group after $name', async ({ baseline, change }) => {
    const before = await keys(reusable([sourceChange], baseline))
    const after = await keys(reusable([{ ...sourceChange, ...change }], baseline))
    if (Object.keys(change).length) {
      for (const stage of ['unit-server', 'unit', 'browser', 'e2e']) expect(after[stage]).not.toBe(before[stage])
    } else {
      const plain = await keys(reusable([sourceChange]))
      for (const stage of ['unit-server', 'unit', 'browser', 'e2e']) expect(after[stage]).not.toBe(plain[stage])
    }
  })

  it.each(['deleted', 'renamed'])('reruns every test group after an end-to-end test is %s', async change => {
    const before = await keys(reusable([sourceChange]))
    const fixture = reusable([sourceChange])
    fixture.git(['switch', 'synthetic-pr'])
    if (change === 'deleted') fixture.git(['rm', '-q', e2eTest])
    else fixture.git(['mv', e2eTest, 'apps/web/e2e/renamed.spec.ts'])
    fixture.git(['commit', '-q', '-m', `synthetic ${change} test`])
    const head = fixture.git(['rev-parse', 'HEAD'])
    fixture.git(['switch', 'main'])
    fixture.git(['reset', '--hard', fixture.base])
    fixture.git(['merge', '--no-ff', 'synthetic-pr', '-m', 'synthetic candidate merge'])
    const merge = fixture.git(['rev-parse', 'HEAD'])
    writeFileSync(fixture.eventPath, JSON.stringify({ ...fixture.event, pull_request: { ...fixture.event.pull_request, head: { sha: head } } }))
    const after = await keys({ ...fixture, env: { ...fixture.env, GITHUB_SHA: merge } })
    for (const stage of ['unit-server', 'unit', 'browser', 'e2e']) expect(after[stage]).not.toBe(before[stage])
  })

  it('reruns every group when a submodule reference changes', async () => {
    const fixture = reusable([sourceChange])
    mkdirSync(join(fixture.directory, 'vendor/synthetic'), { recursive: true })
    const pinned = async (commit: string) => {
      fixture.git(['update-index', '--add', '--cacheinfo', `160000,${commit},vendor/synthetic`])
      const candidate = fixture.git(['commit-tree', fixture.git(['write-tree']), '-p', fixture.base, '-p', fixture.head, '-m', 'pinned submodule'])
      fixture.git(['reset', '-q', '--soft', candidate])
      return keys({ ...fixture, env: { ...fixture.env, GITHUB_SHA: candidate } })
    }
    const first = await pinned(fixture.base)
    const second = await pinned(fixture.head)
    for (const stage of ['checks', 'unit-server', 'unit', 'browser', 'e2e']) expect(second[stage]).not.toBe(first[stage])
  })

  it('keeps a unit-server record when a selected-test PR adds an exclusive end-to-end edit, and invalidates it when the server test changes', async () => {
    const unitOnly = reusable([{ [serverTest]: "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n\n" }])
    const withEndToEnd = reusable([{ [serverTest]: "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n\n" },
      { [e2eTest]: "import { test } from 'vitest'\ntest('synthetic baseline', () => {})\n\n" }])
    const modifiedServerTest = reusable([{ [serverTest]: "import { test } from 'vitest'\ntest('synthetic baseline', () => { /* updated */ })\n" }])
    const firstKey = await key(unitOnly, 'unit-server')
    expect(await key(withEndToEnd, 'unit-server')).toBe(firstKey)
    expect(await key(modifiedServerTest, 'unit-server')).not.toBe(firstKey)
  })

  it('disables reuse for a mainline push, an unknown runner image or a modified checkout', async () => {
    const fixture = reusable([sourceChange])
    expect(await key(fixture, 'checks', undefined, { ...fixture.env, GITHUB_EVENT_NAME: 'push' })).toBe('')
    expect(await key(fixture, 'checks', undefined, { ...fixture.env, ImageVersion: '' })).toBe('')
    fixture.write('apps/server/src/runtime.ts', 'export const runtime = 3\n')
    expect(await key(fixture, 'checks')).toBe('')
  })

  it('records a successful execution and reuses it without running tests again', async () => {
    const fixture = reusable([sourceChange])
    const expected = await key(fixture, 'unit-server', '1/4')
    const env = { ...await plannedEnv(fixture), GITHUB_OUTPUT: join(fixture.records, '..', 'run.txt') }
    expect((await run(fixture.directory, ['run', 'unit-server', '1/4'], env)).code).toBe(0)
    expect(fixture.calls().length).toBeGreaterThan(0)
    expect(output(env.GITHUB_OUTPUT, 'saved')).toBe('true')
    expect(output(env.GITHUB_OUTPUT, 'key')).toBe(expected)
    expect(JSON.parse(readFileSync(join(fixture.records, 'record.json'), 'utf8')))
      .toMatchObject({ stage: 'unit-server', shard: '1/4', run: 'https://github.example/synthetic/clinmesh/actions/runs/101/attempts/1' })

    rmSync(env.CI_TEST_COMMAND_LOG)
    const reused = await run(fixture.directory, ['run', 'unit-server', '1/4'], { ...env, GITHUB_RUN_ID: '102' })
    expect(reused.code).toBe(0)
    expect(fixture.calls()).toEqual([])
    expect(reused.stdout).toContain('https://github.example/synthetic/clinmesh/actions/runs/101/attempts/1')
    expect(readFileSync(fixture.summary, 'utf8')).toMatch(/unit-server 1\/4.*复用.*actions\/runs\/101/)
  })

  it.each([
    { name: 'a corrupt record', record: () => '{"version":' },
    { name: 'a record for another shard', record: (current: Record<string, unknown>) => JSON.stringify({ ...current, shard: '2/4' }) },
    { name: 'a record for other input', record: (current: Record<string, unknown>) => JSON.stringify({ ...current, fingerprint: '0'.repeat(64) }) },
  ])('runs the tests again for $name', async ({ record }) => {
    const fixture = reusable([sourceChange])
    const env = await plannedEnv(fixture)
    expect((await run(fixture.directory, ['run', 'unit-server', '1/4'], env)).code).toBe(0)
    const path = join(fixture.records, 'record.json')
    writeFileSync(path, record(JSON.parse(readFileSync(path, 'utf8'))))
    rmSync(env.CI_TEST_COMMAND_LOG)
    expect((await run(fixture.directory, ['run', 'unit-server', '1/4'], env)).code).toBe(0)
    expect(fixture.calls().length).toBeGreaterThan(0)
  })

  it('keeps a successful execution green when its record cannot be written', async () => {
    const fixture = reusable([sourceChange])
    const outputPath = join(sandbox().directory, 'run.txt')
    writeFileSync(join(fixture.records, '..', 'not-a-directory'), '')
    const result = await run(fixture.directory, ['run', 'checks'], {
      ...await plannedEnv(fixture), CI_SUCCESS_DIR: join(fixture.records, '..', 'not-a-directory'), GITHUB_OUTPUT: outputPath })
    expect(result.code, result.stderr).toBe(0)
    expect(fixture.calls().length).toBeGreaterThan(0)
    expect(output(outputPath, 'saved')).toBeUndefined()
  })

  it('does not record a failed execution or a mainline push', async () => {
    const fixture = reusable([sourceChange])
    const failed = await run(fixture.directory, ['run', 'checks'], { ...await plannedEnv(fixture), CI_TEST_FAIL_ON: 'typecheck' })
    expect(failed.code).not.toBe(0)
    expect(failed.stdout).toContain('checks 1/1：执行（未找到匹配的成功记录）')
    expect(existsSync(join(fixture.records, 'record.json'))).toBe(false)
    const push = { ...fixture.env, GITHUB_EVENT_NAME: 'push' }
    expect((await run(fixture.directory, ['run', 'checks'], await plannedEnv(fixture, push))).code).toBe(0)
    expect(existsSync(join(fixture.records, 'record.json'))).toBe(false)
  })

  it('always runs boot-matrix for docs-only PRs and never reuses or saves a success record even on identical candidate fingerprints', async () => {
    const docsFixture = reusable([{ 'docs/guide.md': '# 指南\n\n纯文档变更。\n' }])
    const docsEnv = { ...await plannedEnv(docsFixture), GITHUB_OUTPUT: join(docsFixture.records, '..', 'docs-boot.txt') }
    expect(JSON.parse(docsEnv.CI_PLAN)).toMatchObject({ mode: 'docs' })
    expect(await key(docsFixture, 'boot-matrix', undefined, docsFixture.env, docsEnv)).toBe('')

    const docsRun = await run(docsFixture.directory, ['run', 'boot-matrix'], docsEnv)
    expect(docsRun.code, docsRun.stderr).toBe(0)
    expect(docsFixture.calls().map(call => call.args)).toEqual([['test:boot-matrix']])
    expect(output(docsEnv.GITHUB_OUTPUT, 'saved')).toBeUndefined()
    expect(existsSync(join(docsFixture.records, 'record.json'))).toBe(false)

    // Even when a PR has identical candidate content and another stage hits a cached success record,
    // boot-matrix still executes pnpm test:boot-matrix and ignores any pre-existing record.json.
    const prFixture = reusable([sourceChange])
    const prEnv = { ...await plannedEnv(prFixture), GITHUB_OUTPUT: join(prFixture.records, '..', 'pr-boot.txt') }
    expect(await key(prFixture, 'boot-matrix', undefined, prFixture.env, prEnv)).toBe('')
    expect(await key(prFixture, 'unit-server', '1/4', prFixture.env, prEnv)).toMatch(/^ci-success-v2-pr1-/)

    mkdirSync(prFixture.records, { recursive: true })
    writeFileSync(join(prFixture.records, 'record.json'), JSON.stringify({
      version: 2,
      fingerprint: 'a'.repeat(64),
      stage: 'boot-matrix',
      shard: '1/1',
      run: 'https://github.example/synthetic/clinmesh/actions/runs/99/attempts/1',
    }))

    const firstBoot = await run(prFixture.directory, ['run', 'boot-matrix'], prEnv)
    expect(firstBoot.code, firstBoot.stderr).toBe(0)
    expect(firstBoot.stdout).toContain('启动矩阵每次合入必跑，不复用成功记录')
    expect(prFixture.calls().map(call => call.args)).toEqual([['test:boot-matrix']])
    expect(output(prEnv.GITHUB_OUTPUT, 'saved')).toBeUndefined()

    rmSync(prEnv.CI_TEST_COMMAND_LOG)
    const secondBoot = await run(prFixture.directory, ['run', 'boot-matrix'], { ...prEnv, GITHUB_RUN_ID: '102' })
    expect(secondBoot.code, secondBoot.stderr).toBe(0)
    expect(secondBoot.stdout).toContain('执行（启动矩阵每次合入必跑，不复用成功记录）')
    expect(secondBoot.stdout).not.toContain('复用，来源')
    expect(prFixture.calls().map(call => call.args)).toEqual([['test:boot-matrix']])
  })
})
