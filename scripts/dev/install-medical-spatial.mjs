import { execFileSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const prepare = process.argv[2] === '--prepare'
function pnpm(cwd, ...args) {
  // Each project pins its own pnpm version. Let Corepack select it from the target directory.
  const launcher = process.env.COREPACK_ROOT
    ? resolve(process.env.COREPACK_ROOT, 'dist/pnpm.js')
    : process.env.npm_execpath
  execFileSync(process.execPath, [launcher, ...args], { cwd, stdio: 'inherit' })
}
let source = process.argv[2]
if (prepare) {
  const configured = process.env.CLINMESH_SPATIAL_ROOT ?? parseEnv(await readFile(resolve(root, '.env'), 'utf8')).CLINMESH_SPATIAL_ROOT
  if (!configured || !process.env.npm_execpath) throw new Error('Set CLINMESH_SPATIAL_ROOT and run pnpm imaging:setup')
  const installation = resolve(configured)
  const metadata = JSON.parse(await readFile(resolve(installation, 'package.json'), 'utf8'))
  if (metadata.name !== 'medical-spatial') throw new Error('Expected a Medical Spatial installation')
  pnpm(installation, 'host:prepare')
  source = resolve(installation, 'packages/imaging')
}
if (!source) throw new Error('Pass the directory of the built @medical-spatial/imaging package')
const manifest = JSON.parse(await readFile(resolve(source, 'package.json'), 'utf8'))
if (manifest.name !== '@medical-spatial/imaging') throw new Error('Expected @medical-spatial/imaging')
const entries = await Promise.all(['surface-viewport', 'ct-stack', 'brush'].map(async name => {
  const entry = manifest.exports['./' + name]?.import
  if (entry !== './dist/' + name + '.js') throw new Error('Missing SDK export: ' + name)
  const js = await readFile(resolve(source, entry), 'utf8')
  return [name, js.split('//# sourceMappingURL=')[0]]
}))
const host = resolve(source, '../host')
const hostManifest = JSON.parse(await readFile(resolve(host, 'package.json'), 'utf8'))
if (hostManifest.name !== '@medical-spatial/host') throw new Error('Expected @medical-spatial/host')
for (const name of ['session', 'agent', 'viewer', 'react']) {
  const js = await readFile(resolve(host, 'dist', name + '.js'), 'utf8')
  entries.push([name, js.split('//# sourceMappingURL=')[0]])
}
const runtime = await readFile(resolve(host, 'dist/runtime.js'), 'utf8')
const server = resolve(import.meta.dirname, '../../apps/server/.medical-spatial')
await mkdir(server, { recursive: true })
await writeFile(resolve(server, 'session.js'), await readFile(resolve(host, 'dist/session.js')))
await writeFile(resolve(server, 'runtime.js'), runtime)
const dest = resolve(import.meta.dirname, '../../apps/web/.medical-spatial')
await mkdir(dest, { recursive: true })
for (const [name, js] of entries) await writeFile(resolve(dest, name + '.js'), js)
console.log('Medical Spatial host and CT viewer SDK installed', manifest.version)
if (prepare) pnpm(root, '--filter', '@clinmesh/web', 'build')
