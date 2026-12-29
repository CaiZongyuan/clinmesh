import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const MAX_BYTES = 2_000_000
const consultationOtherWorkspace = /^src\/(?:features\/(?:(?!outpatient\/).*?-workspace\.tsx|outpatient\/(?:registrar|triage)-workspace\.tsx|simulation\/(?!index\.ts$)|pharmacy\/inpatient-)|shell\/spaces\/)/
const careOperationsOtherWorkspace = /^src\/(?:features\/(?:.*?-workspace\.tsx|outpatient\/doctor-|simulation\/(?!index\.ts$)|pharmacy\/inpatient-)|shell\/spaces\/)/

export interface StaffEntrySpec {
  readonly route: string
  readonly controller: string
  readonly otherWorkspace?: RegExp
}

export const consultationEntry: StaffEntrySpec = {
  route: '/consultation',
  controller: 'src/features/outpatient/doctor-case-controller.tsx',
  otherWorkspace: consultationOtherWorkspace,
}
export const careOperationsEntry: StaffEntrySpec = {
  route: '/care-operations',
  controller: 'src/features/longitudinal-care/care-operations-workspace.tsx',
  otherWorkspace: careOperationsOtherWorkspace,
}
const heavyModule = /^(?:src\/plugins\/(?:imaging-viewer|medical-spatial)\/|virtual:clinmesh-chart-umd-raw)|(?:^|\/)node_modules\/(?:chart\.js|openseadragon|dompurify|@medical-spatial|@cornerstonejs)\//
const moduleSchema = z.record(z.string(), z.array(z.string()))
const nonDefaultTab = /^src\/features\/outpatient\/(?:closure-panel|prescription-page|diagnosis-page|catalog-picker-dialogs|consultation-page)\.tsx$/
const nonDefaultRuntime = /^(?:src\/features\/data-governance\/modules-and-packs-settings-page\.tsx|src\/shell\/(?:inpatient-write-intent|simulation-api|registration-api|billing-api|staff-accounts-api|pharmacy-api)\.ts|\.\.\/\.\.\/packages\/contracts\/src\/(?:his-operations(?:-runtime)?|inpatient-drg-payer|inpatient-surgery|disease-pack-exam|scenario|refunds|insurance|staff-accounts)\.ts)$/
const manifestSchema = z.record(z.string(), z.object({
  file: z.string().regex(/^[^/\\][^\\]*$/).refine(file => !file.split('/').includes('..')),
  imports: z.array(z.string()).optional(),
  isEntry: z.boolean().optional(),
}))

export function measureStaffEntry(
  dist: string,
  browserScripts: readonly string[],
  entry: StaffEntrySpec = consultationEntry,
) {
  const otherWorkspace = entry.otherWorkspace
    ?? (entry.controller.startsWith('src/features/outpatient/') ? consultationOtherWorkspace : careOperationsOtherWorkspace)
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(dist, '.vite/manifest.json'), 'utf8')))
  if (!manifest['index.html']?.isEntry) throw new Error('Missing staff entry index.html')
  const modules = moduleSchema.parse(JSON.parse(readFileSync(join(dist, '.vite/staff-modules.json'), 'utf8')))
  const keysByFile = new Map(Object.entries(manifest).map(([key, chunk]) => [chunk.file, key]))
  const observed = new Set<string>()
  const files = new Map<string, number>()
  const visited = new Set<string>()
  const forbidden: string[] = []

  function visit(key: string) {
    if (visited.has(key)) return
    visited.add(key)
    const chunk = manifest[key]
    if (!chunk || !/\.[cm]?js$/.test(chunk.file)) throw new Error(`Missing JS chunk for ${key}`)
    const sources = modules[chunk.file]
    if (!sources) throw new Error(`Missing module attribution for ${chunk.file}`)
    for (const source of new Set([key, ...sources])) {
      if ((source !== entry.controller && otherWorkspace.test(source)) || heavyModule.test(source) || nonDefaultRuntime.test(source)
        || /^\.\.\/\.\.\/packages\/contracts\/src\/(?:agent-sessions|artifacts|open-artifact|medical-spatial)\.ts$/.test(source)
        || nonDefaultTab.test(source) || source === 'src/features/cds/clinical-scores-panel.tsx' || source === 'src/shell/workspace-en-US.ts'
        || /^\.\.\/\.\.\/packages\/ui\/src\/components\/(?:command|radio-group|message-scroller)\.tsx$/.test(source)) {
        forbidden.push(`${chunk.file}: ${source}`)
      }
    }
    if (!files.has(chunk.file)) files.set(chunk.file, statSync(join(dist, chunk.file)).size)
    for (const dependency of chunk.imports ?? []) visit(dependency)
  }

  for (const script of browserScripts) {
    const file = new URL(script, 'https://localhost/').pathname.slice(1)
    const key = keysByFile.get(file)
    if (!key) throw new Error(`Unrecognized staff script: ${file}`)
    observed.add(file)
    visit(key)
  }
  if (!observed.has(manifest['index.html'].file) || ![...observed].some(file => modules[file]?.includes(entry.controller))) {
    throw new Error(`Staff entry not observed: index.html + ${entry.controller}`)
  }

  const resources = [...files].map(([file, bytes]) => ({ file, bytes })).sort((a, b) => b.bytes - a.bytes)
  const bytes = resources.reduce((sum, resource) => sum + resource.bytes, 0)
  return { entry: entry.route, bytes, limitExclusive: MAX_BYTES, withinBudget: bytes < MAX_BYTES, forbidden, resources }
}

export function verifyStaffEntryBudget(dist: string, browserScripts: readonly string[], entry: StaffEntrySpec = consultationEntry) {
  const report = measureStaffEntry(dist, browserScripts, entry)
  if (!report.withinBudget || report.forbidden.length > 0) {
    throw new Error(`Staff entry failed:\n${JSON.stringify(report, null, 2)}`)
  }
  return report
}
