import { globSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { z } from 'zod'

export function patientModule(id: string) {
  if (id.includes('..')) return false
  if (id.startsWith('packages/openui/src/clinical/') || id.startsWith('chart.js/')) return false
  return (
    /^(?:react|react-dom|scheduler|lucide-react|clsx|tailwind-merge|class-variance-authority|@ui-sdk\/(?:core|react)|@openuidev\/(?:lang-core|react-lang)|zod\/v4\/(?:core|mini)|apps\/patient-h5\/src|packages\/ui\/src|packages\/openui\/src\/(?:patient|validator))\//.test(id)
    || [
      'apps/patient-h5/index.html',
      'packages/contracts/src/patient-channel.ts',
      'packages/contracts/src/visit-fact-display.ts',
      'packages/contracts/src/openui.ts',
      'packages/contracts/src/artifacts.ts',
      '\0vite/modulepreload-polyfill.js',
      '\0vite/preload-helper.js',
      '\0commonjsHelpers.js',
    ].includes(id)
    || /^\0.*commonjs-exports/.test(id)
    || /^\0.*commonjs-proxy/.test(id)
  )
}

export function patientLazyOpenUiModule(id: string) {
  if (id.includes('..')) return false
  if (id.startsWith('packages/openui/src/clinical/') || id.startsWith('chart.js/')) return false
  return (
    patientModule(id)
    || /^(?:@openuidev\/observability|zod\/v4\/classic)\//.test(id)
  )
}

export function patientBudget(files: string[], gzipBytes: (file: string) => number) {
  let total = 0
  for (const file of new Set(files)) total += gzipBytes(file)
  if (total > 1_000_000) throw new Error('患者入口 gzip 超限 ' + total)
  return total
}

export function verifyPatientEntry(root: string, requests: string[]) {
  const read = (file: string): unknown => JSON.parse(readFileSync(resolve(root, '.vite', file), 'utf8'))
  const inventory = z.record(z.string(), z.array(z.string()).nonempty()).parse(read('modules.json'))
  const manifest = z.record(
    z.string(),
    z.object({
      file: z.string(),
      imports: z.array(z.string()).optional(),
      isDynamicEntry: z.boolean().optional(),
      src: z.string().optional(),
    }),
  ).parse(read('manifest.json'))
  const scripts = globSync('**/*.{js,mjs,cjs}', { cwd: root }).map(file => file.replaceAll('\\', '/'))
  const files = new Set<string>()
  function visit(key: string) {
    const chunk = manifest[key]
    if (!chunk) throw new Error('患者入口缺少构建记录')
    if (files.has(chunk.file)) return
    files.add(chunk.file)
    chunk.imports?.forEach(visit)
  }
  visit('index.html')
  const lazyOpenUiFiles = new Set(
    Object.values(manifest)
      .filter(
        chunk =>
          chunk.isDynamicEntry === true
          && chunk.src?.endsWith('packages/openui/src/patient/patient-renderer.tsx')
          && !files.has(chunk.file),
      )
      .map(chunk => chunk.file),
  )
  for (const file of scripts) {
    const allowed = lazyOpenUiFiles.has(file) ? patientLazyOpenUiModule : patientModule
    if (!inventory[file]?.every(allowed)) throw new Error('患者包模块越界或归属缺失 ' + file)
  }
  if (!requests.includes('/p/' + manifest['index.html']!.file)) throw new Error('患者入口未加载')
  for (const path of requests) {
    if (!path.startsWith('/p/')) throw new Error('患者脚本超出范围')
    files.add(path.slice(3))
  }
  const total = patientBudget([...files], file => {
    if (!scripts.includes(file)) throw new Error('患者脚本无法映射')
    const bytes = gzipSync(readFileSync(resolve(root, file))).byteLength
    console.log(file, bytes)
    return bytes
  })
  console.log('患者入口 gzip 字节数', total)
}
