import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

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

export default defineConfig({
  plugins: [react(), tailwindcss(), chartUmdRawPlugin(), uiSdkWebBundleRawPlugin(), widgetRuntimeDevCorsPlugin()],
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        widgetRuntime: resolve(import.meta.dirname, 'widget-runtime/index.html'),
      },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:51868',
        ws: true,
      },
      '/fhir': 'http://127.0.0.1:51868',
      '^/p(?:/|$)': 'http://127.0.0.1:51868',
    },
  },
})
