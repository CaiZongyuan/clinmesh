import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, posix, relative, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin, type UserConfig } from 'vite'

const VIRTUAL_CHART_UMD_ID = 'virtual:clinmesh-chart-umd-raw'
const RESOLVED_VIRTUAL_CHART_UMD_ID = `\0${VIRTUAL_CHART_UMD_ID}`

const VIRTUAL_UI_SDK_WEB_ID = 'virtual:clinmesh-ui-sdk-web-raw'
const RESOLVED_VIRTUAL_UI_SDK_WEB_ID = `\0${VIRTUAL_UI_SDK_WEB_ID}`

const WIDGET_UI_SDK_WEB_ENTRIES = [
  '@ui-sdk/web/accordion',
  '@ui-sdk/web/collapsible',
  '@ui-sdk/web/meter',
  '@ui-sdk/web/progress',
  '@ui-sdk/web/segmented-control',
  '@ui-sdk/web/select',
  '@ui-sdk/web/slider',
  '@ui-sdk/web/switch',
  '@ui-sdk/web/tabs',
  '@ui-sdk/web/timeline',
  '@ui-sdk/web/toggle',
] as const

export function chartUmdRawPlugin(): Plugin {
  return {
    name: 'clinmesh-chart-umd-raw',
    resolveId(id) {
      if (id === VIRTUAL_CHART_UMD_ID) return RESOLVED_VIRTUAL_CHART_UMD_ID
      return null
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_CHART_UMD_ID) return null
      const req = createRequire(import.meta.url)
      const chartEntry = req.resolve('chart.js')
      const umdPath = resolve(dirname(chartEntry), 'chart.umd.js')
      const rawSource = readFileSync(umdPath, 'utf8')
      return `export default ${JSON.stringify(rawSource)};`
    },
  }
}

let cachedUiSdkWebBundle: string | null = null

export function uiSdkWebBundleRawPlugin(): Plugin {
  return {
    name: 'clinmesh-ui-sdk-web-raw',
    resolveId(id) {
      if (id === VIRTUAL_UI_SDK_WEB_ID) return RESOLVED_VIRTUAL_UI_SDK_WEB_ID
      return null
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_UI_SDK_WEB_ID) return null
      if (cachedUiSdkWebBundle === null) {
        const req = createRequire(import.meta.url)
        const viteReq = createRequire(req.resolve('vite/package.json'))
        const esbuild = viteReq('esbuild') as {
          buildSync: (opts: {
            stdin: { contents: string; resolveDir: string; loader: 'js' }
            bundle: boolean
            format: 'iife'
            minify: boolean
            target: string
            write: false
          }) => { outputFiles: Array<{ text: string }> }
        }
        const entryCode = WIDGET_UI_SDK_WEB_ENTRIES
          .map(spec => `import ${JSON.stringify(spec)};`)
          .join('\n')
        const result = esbuild.buildSync({
          stdin: {
            contents: entryCode,
            resolveDir: import.meta.dirname,
            loader: 'js',
          },
          bundle: true,
          format: 'iife',
          minify: true,
          target: 'es2020',
          write: false,
        })
        cachedUiSdkWebBundle = result.outputFiles[0]?.text ?? ''
      }
      return `export default ${JSON.stringify(cachedUiSdkWebBundle)};`
    },
  }
}

const DEV_STATIC_CORS_PREFIXES = [
  '/widget-runtime/',
  '/assets/',
  '/@vite/',
  '/@fs/',
  '/@id/',
  '/@react-refresh',
  '/src/',
  '/node_modules/',
]

const WIDGET_RUNTIME_DEV_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'self' ws: wss:",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ')

function widgetRuntimeDevCorsPlugin(): Plugin {
  return {
    name: 'clinmesh-widget-runtime-dev-cors',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const method = req.method?.toUpperCase()
        const url = req.url ?? ''
        if (
          (method === 'GET' || method === 'HEAD')
          && DEV_STATIC_CORS_PREFIXES.some(prefix => url.startsWith(prefix))
        ) {
          res.setHeader('Access-Control-Allow-Origin', '*')
        }
        if ((method === 'GET' || method === 'HEAD') && url.startsWith('/widget-runtime/')) {
          res.setHeader('Content-Security-Policy', WIDGET_RUNTIME_DEV_CSP)
          res.setHeader('X-Content-Type-Options', 'nosniff')
          res.setHeader('Referrer-Policy', 'no-referrer')
        }
        next()
      })
    },
  }
}

// Some browsers cache failed module fetches by URL for the lifetime of the page.
// Keep the static import for Vite preload analysis. Only a later call after failure
// may use a new URL, always derived from the same Rollup output file.
function retryFailedImports(): Plugin {
  return {
    name: 'clinmesh-retry-failed-imports',
    apply: 'build',
    renderDynamicImport({ format, chunk, targetChunk }) {
      if (format !== 'es' || !targetChunk) return null
      const path = posix.relative(posix.dirname(chunk.fileName), targetChunk.fileName)
      return { left: `__cmLoadChunk(${JSON.stringify('./' + path)}, () => import(`, right: '))' }
    },
    renderChunk(code) {
      if (!code.includes('__cmLoadChunk(')) return null
      return {
        code: `const __cmFailures = new Map()
function __cmLoadChunk(path, load) {
  const attempt = __cmFailures.get(path) ?? 0
  const url = attempt ? path + '?retry=' + attempt : path
  const pending = attempt ? import(url) : load()
  return pending.catch(error => {
    __cmFailures.set(path, attempt + 1)
    // Only a missing chunk warrants discarding the current page.
    const href = new URL(url, import.meta.url).href
    const status = performance.getEntriesByName(href, 'resource').at(-1)?.responseStatus
    if ((status === 404 || status === 410) && error instanceof Error && Object.isExtensible(error)) {
      error[Symbol.for('clinmesh.missingChunk')] = true
    }
    throw error
  })
}
${code}`,
        map: null,
      }
    },
  }
}

function staffModuleManifest(): Plugin {
  return {
    name: 'clinmesh-staff-module-manifest',
    apply: 'build',
    generateBundle(_, bundle) {
      const modules: Record<string, string[]> = {}
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        modules[chunk.fileName] = Object.entries(chunk.modules)
          .filter(([, info]) => info.renderedLength > 0)
          .map(([id]) => id.startsWith('\0') ? id.slice(1) : relative(import.meta.dirname, id).replaceAll('\\', '/'))
          .filter(id => id.startsWith('src/') || id.startsWith('../../packages/') || id.startsWith('virtual:clinmesh-') || /node_modules\/(chart\.js|openseadragon|dompurify)\//.test(id))
      }
      this.emitFile({ type: 'asset', fileName: '.vite/staff-modules.json', source: JSON.stringify(modules) })
    },
  }
}

const contractsRoot = `${resolve(import.meta.dirname, '../../packages/contracts/src').replaceAll('\\', '/')}/`

// Rollup keeps every top-level `z.object(...)` of an included module because it cannot prove the call pure.
// Contract declarations only construct values, so unreferenced ones may be dropped.
export function pureContractDeclarationsPlugin(): Plugin {
  return {
    name: 'clinmesh-pure-contract-declarations',
    apply: 'build',
    transform(code, id) {
      if (!id.startsWith(contractsRoot)) return null
      const starts = new Set<number>()
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(visit)
        if (value === null || typeof value !== 'object') return
        const node = value as { type?: string; start?: number }
        if (node.type !== undefined && /Function|Class/.test(node.type)) return
        if ((node.type === 'CallExpression' || node.type === 'NewExpression') && node.start !== undefined) starts.add(node.start)
        Object.values(node).forEach(visit)
      }
      for (const statement of this.parse(code).body) {
        const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
        if (declaration?.type === 'VariableDeclaration') visit(declaration)
      }
      let result = code
      for (const start of [...starts].sort((a, b) => b - a)) {
        result = `${result.slice(0, start)}/*#__PURE__*/ ${result.slice(start)}`
      }
      return { code: result, map: null }
    },
  }
}

const declarationOnlyModules = new Set([
  '../../packages/ui/src/components/message-scroller.tsx',
  'src/features/pharmacy/index.ts',
  'src/features/assistant/agent-sessions-api.ts',
  'src/features/assistant/artifact-export.ts',
  'src/features/assistant/tool-display-labels.ts',
  'src/features/assistant/work-process-block.tsx',
  'src/features/clinical-proposal/inpatient-changeset.tsx',
  'src/features/billing-drg/inpatient-surgery-completion-draft.ts',
  'src/features/data-governance/schemas.ts',
  'src/features/data-governance/topology.ts',
  'src/features/data-governance/modules-and-packs-settings-page.tsx',
  'src/shell/inpatient-write-intent.ts',
].map(path => resolve(import.meta.dirname, path).replaceAll('\\', '/')))

export const PATIENT_DEV_PROXY_PATH_PATTERN = '^/p(?:/|\\?|$)'

export function resolveDevProxyTarget(env: Record<string, string | undefined> = process.env): string {
  const explicitOrigin = env.CLINMESH_DEV_API_ORIGIN?.trim()
  if (explicitOrigin) return explicitOrigin.replace(/\/+$/, '')
  const port = env.CLINMESH_PORT?.trim() || '51868'
  return `http://127.0.0.1:${port}`
}

export function createWebDevProxy(
  target = resolveDevProxyTarget(),
): NonNullable<NonNullable<UserConfig['server']>['proxy']> {
  return {
    '/api': {
      target,
      ws: true,
    },
    '/fhir': target,
    [PATIENT_DEV_PROXY_PATH_PATTERN]: target,
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), chartUmdRawPlugin(), uiSdkWebBundleRawPlugin(), widgetRuntimeDevCorsPlugin(), retryFailedImports(), pureContractDeclarationsPlugin(), staffModuleManifest()],
  build: {
    manifest: true,
    rollupOptions: {
      treeshake: {
        moduleSideEffects: id => !declarationOnlyModules.has(id) && !id.startsWith(contractsRoot),
      },
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        widgetRuntime: resolve(import.meta.dirname, 'widget-runtime/index.html'),
      },
    },
  },
  server: {
    proxy: createWebDevProxy(),
  },
})
