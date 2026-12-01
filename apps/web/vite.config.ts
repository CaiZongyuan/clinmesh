import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const VIRTUAL_CHART_UMD_ID = 'virtual:clinmesh-chart-umd-raw'
const RESOLVED_VIRTUAL_CHART_UMD_ID = `\0${VIRTUAL_CHART_UMD_ID}`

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
        next()
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), chartUmdRawPlugin(), widgetRuntimeDevCorsPlugin()],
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
    },
  },
})
