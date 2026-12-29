import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { careOperationsEntry, measureStaffEntry, verifyStaffEntryBudget } from './staff-entry-budget.ts'
import { observeStaffScripts } from './staff-entry-scripts.ts'

const doctor = 'src/features/outpatient/doctor-case-controller.tsx'
const observed = ['/assets/main.js', '/assets/doctor.js']
const scenario = 'src/features/simulation/scenario-data-workspace.tsx'
let dist: string

function fixture(doctorBytes: number, extraImports: string[] = []) {
  dist = mkdtempSync(join(tmpdir(), 'clinmesh-staff-'))
  mkdirSync(join(dist, '.vite'))
  mkdirSync(join(dist, 'assets'))
  const manifest = {
    'index.html': { file: 'assets/main.js', isEntry: true, imports: ['common', ...extraImports], dynamicImports: [doctor, scenario] },
    [doctor]: { file: 'assets/doctor.js', imports: ['common'], dynamicImports: ['editor'] },
    common: { file: 'assets/common.js', imports: ['runtime'] },
    runtime: { file: 'assets/runtime.js' },
    editor: { file: 'assets/editor.js', imports: ['common'] },
    [scenario]: { file: 'assets/scenario.js' },
  }
  writeFileSync(join(dist, '.vite/manifest.json'), JSON.stringify(manifest))
  writeFileSync(join(dist, '.vite/staff-modules.json'), JSON.stringify(Object.fromEntries(
    Object.entries(manifest).map(([key, chunk]) => [chunk.file, [key]]),
  )))
  for (const { file } of Object.values(manifest)) {
    writeFileSync(join(dist, file), Buffer.alloc(file === 'assets/doctor.js' ? doctorBytes : 100))
  }
  return dist
}

afterEach(() => {
  rmSync(dist, { force: true, recursive: true })
})

it('counts the authenticated workspace and transitive dependencies once per file', () => {
  const report = verifyStaffEntryBudget(fixture(1_999_699), observed)
  expect(report.bytes).toBe(1_999_999)
  expect(report.resources).toHaveLength(4)
})

it('counts the real controller when Rollup folds the route facade into a shared chunk', () => {
  fixture(1000)
  const manifestPath = join(dist, '.vite/manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest['_doctor-hash.js'] = manifest[doctor]
  delete manifest[doctor]
  manifest['index.html'].dynamicImports = ['_doctor-hash.js', scenario]
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const modulesPath = join(dist, '.vite/staff-modules.json')
  const modules = JSON.parse(readFileSync(modulesPath, 'utf8'))
  modules['assets/doctor.js'] = [
    'src/features/outpatient/doctor-case-controller.tsx',
    'src/features/outpatient/doctor-order-workspace.tsx',
    'src/features/outpatient/investigation-request-workspace.tsx',
  ]
  modules['assets/main.js'] = ['src/features/simulation/index.ts']
  writeFileSync(modulesPath, JSON.stringify(modules))
  expect(verifyStaffEntryBudget(dist, observed).bytes).toBe(1300)
})

it.each([2_000_000, 2_000_001])('fails at %i raw bytes and identifies the largest chunk', bytes => {
  expect(() => verifyStaffEntryBudget(fixture(bytes - 300), observed)).toThrow(
    new RegExp(`"bytes": ${bytes}[\\s\\S]*assets/doctor\\.js`),
  )
})

it('adds observed browser scripts with their static imports and ignores repeated URLs', () => {
  const report = verifyStaffEntryBudget(fixture(50), [
    ...observed,
    'https://localhost/assets/editor.js?t=1',
    '/assets/editor.js',
    'assets/doctor.js',
  ])
  expect(report.bytes).toBe(450)
})

it('rejects equality when only the observed dynamic editor reaches the limit', () => {
  fixture(1_999_600)
  expect(verifyStaffEntryBudget(dist, observed).bytes).toBe(1_999_900)
  const scripts = [...observed, '/assets/editor.js']
  expect(measureStaffEntry(dist, scripts)).toMatchObject({ bytes: 2_000_000, withinBudget: false })
  expect(() => verifyStaffEntryBudget(dist, scripts)).toThrow('assets/editor.js')
})

it('requires both the observed bootstrap and the selected entry controller', () => {
  fixture(10)
  const entry = { route: '/another', controller: 'editor' }
  expect(() => verifyStaffEntryBudget(dist, [], entry)).toThrow('not observed')
  expect(() => verifyStaffEntryBudget(dist, observed, entry)).toThrow('not observed')
  expect(() => verifyStaffEntryBudget(dist, ['/assets/editor.js'], entry)).toThrow('not observed')
  expect(verifyStaffEntryBudget(dist, ['/assets/main.js', '/assets/editor.js'], entry)).toMatchObject({ entry: '/another', bytes: 400 })
})

it('rejects a static dependency on the simulation workspace even under budget', () => {
  expect(() => verifyStaffEntryBudget(fixture(10, [scenario]), observed)).toThrow(scenario)
})

it.each([
  'src/features/outpatient/closure-panel.tsx',
  'src/features/outpatient/prescription-page.tsx',
  'src/features/outpatient/diagnosis-page.tsx',
  'src/features/outpatient/catalog-picker-dialogs.tsx',
  'src/features/outpatient/consultation-page.tsx',
  'src/features/cds/clinical-scores-panel.tsx',
  'src/shell/workspace-en-US.ts',
  '../../packages/ui/src/components/radio-group.tsx',
  '../../packages/ui/src/components/message-scroller.tsx',
  'src/features/simulation/director.tsx',
  'src/features/inpatient/inpatient-workspace.tsx',
  'src/features/pharmacy/inpatient-execution-drafts.ts',
  'src/features/pharmacy/inpatient-order-batch.ts',
  'src/features/pharmacy/inpatient-order-drafts.ts',
  'src/features/data-governance/modules-and-packs-settings-page.tsx',
  'src/shell/inpatient-write-intent.ts',
  '../../packages/ui/src/components/command.tsx',
  '../../packages/contracts/src/his-operations.ts',
  '../../packages/contracts/src/his-operations-runtime.ts',
  '../../packages/contracts/src/inpatient-drg-payer.ts',
  '../../packages/contracts/src/inpatient-surgery.ts',
  '../../packages/contracts/src/refunds.ts',
  '../../packages/contracts/src/insurance.ts',
  '../../packages/contracts/src/staff-accounts.ts',
  '../../packages/contracts/src/agent-sessions.ts',
  '../../packages/contracts/src/artifacts.ts',
  '../../packages/contracts/src/open-artifact.ts',
  '../../packages/contracts/src/medical-spatial.ts',
  'src/shell/simulation-api.ts',
  'src/shell/registration-api.ts',
  '../../packages/contracts/src/scenario.ts',
  '../../packages/contracts/src/disease-pack-exam.ts',
  'src/plugins/imaging-viewer/index.tsx',
  'src/plugins/medical-spatial/plugin.tsx',
  'node_modules/chart.js/dist/chart.js',
  'node_modules/dompurify/dist/purify.es.mjs',
  'node_modules/openseadragon/build/openseadragon.js',
  'node_modules/@medical-spatial/host/dist/react.js',
  'node_modules/@cornerstonejs/core/dist/esm/index.js',
])('identifies %s folded into a shared chunk', source => {
  fixture(10)
  writeFileSync(join(dist, '.vite/staff-modules.json'), JSON.stringify({
    'assets/main.js': ['src/main.tsx'],
    'assets/common.js': [source],
    'assets/runtime.js': ['runtime'],
    'assets/doctor.js': [doctor],
  }))
  expect(() => verifyStaffEntryBudget(dist, observed)).toThrow(source)
})

it('accepts careOperationsEntry with only shell and care-operations modules', () => {
  fixture(10)
  const manifestPath = join(dist, '.vite/manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest[careOperationsEntry.controller] = { file: 'assets/care-ops.js', imports: ['common'] }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  writeFileSync(join(dist, 'assets/care-ops.js'), Buffer.alloc(120))
  writeFileSync(join(dist, '.vite/staff-modules.json'), JSON.stringify({
    'assets/main.js': ['src/main.tsx', 'src/features/outpatient/index.ts', 'src/features/outpatient/floating-consultation-store.ts'],
    'assets/common.js': ['common'],
    'assets/runtime.js': ['runtime'],
    'assets/care-ops.js': [careOperationsEntry.controller],
  }))
  const report = verifyStaffEntryBudget(dist, ['/assets/main.js', '/assets/care-ops.js'], careOperationsEntry)
  expect(report).toMatchObject({ entry: '/care-operations', bytes: 420, forbidden: [] })
})

it.each([
  'src/features/outpatient/doctor-workspace.tsx',
  'src/features/outpatient/doctor-case-controller.tsx',
  'src/features/outpatient/doctor-order-workspace.tsx',
  'src/features/outpatient/investigation-request-workspace.tsx',
  'src/features/outpatient/registrar-workspace.tsx',
  'src/features/outpatient/triage-workspace.tsx',
  'src/features/inpatient/inpatient-workspace.tsx',
])('rejects %s leaked into careOperationsEntry', source => {
  fixture(10)
  const manifestPath = join(dist, '.vite/manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest[careOperationsEntry.controller] = { file: 'assets/care-ops.js', imports: ['common'] }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  writeFileSync(join(dist, 'assets/care-ops.js'), Buffer.alloc(120))
  writeFileSync(join(dist, '.vite/staff-modules.json'), JSON.stringify({
    'assets/main.js': ['src/main.tsx'],
    'assets/common.js': [source],
    'assets/runtime.js': ['runtime'],
    'assets/care-ops.js': [careOperationsEntry.controller],
  }))
  expect(() => verifyStaffEntryBudget(dist, ['/assets/main.js', '/assets/care-ops.js'], careOperationsEntry)).toThrow(source)
})

it('fails closed on missing production output or unmapped browser scripts', () => {
  fixture(10)
  expect(() => verifyStaffEntryBudget(dist, ['/assets/extra.js'])).toThrow('extra.js')
  rmSync(join(dist, 'assets/doctor.js'))
  expect(() => verifyStaffEntryBudget(dist, observed)).toThrow('doctor.js')
  rmSync(join(dist, '.vite/manifest.json'))
  expect(() => verifyStaffEntryBudget(dist, observed)).toThrow('manifest.json')
})

it('rejects a shell-only trace even when the build contains an unrequested doctor chunk', () => {
  fixture(10)
  expect(() => verifyStaffEntryBudget(dist, ['/assets/main.js'])).toThrow(/not observed/)
})

it('cannot use an empty shell as the workspace', () => {
  fixture(10)
  writeFileSync(join(dist, '.vite/manifest.json'), JSON.stringify({
    'index.html': { file: 'assets/main.js', isEntry: true },
  }))
  expect(() => verifyStaffEntryBudget(dist, ['/assets/main.js'])).toThrow(doctor)
})

it('counts late scripts through completion and resets the quiet window independently of SSE', async () => {
  fixture(1_999_600)
  vi.useFakeTimers()
  try {
    const origin = 'https://localhost'
    const trace = observeStaffScripts(origin)
    const script = (path: string, finished = async (): Promise<null> => null) => trace.observe({
      url: () => origin + path, resourceType: () => 'script', response: async () => ({ ok: () => true, finished }),
    })
    trace.observe({ url: () => origin + '/events', resourceType: () => 'eventsource', response: () => new Promise(() => {}) })
    for (const path of observed) script(path)
    const result = trace.settled()
    await vi.advanceTimersByTimeAsync(400)
    let release!: () => void
    const pending = new Promise<null>(resolve => { release = () => resolve(null) })
    script('/assets/doctor.js?late', () => pending)
    await vi.advanceTimersByTimeAsync(600)
    release()
    await vi.advanceTimersByTimeAsync(400)
    script('/assets/editor.js')
    await vi.runAllTimersAsync()
    const urls = await result
    expect(measureStaffEntry(dist, urls).bytes).toBe(2_000_000)
    expect(() => verifyStaffEntryBudget(dist, urls)).toThrow('assets/editor.js')
  } finally {
    vi.useRealTimers()
  }
})
