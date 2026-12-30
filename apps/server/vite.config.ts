import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { OFFLINE_RUNTIME_ASSET_PATHS } from './src/runtime-asset-paths.ts'

/**
 * 将官方内置 v2 专病包、医院基础层配置与 QuickJS 算子沙箱 WebAssembly 文件
 * 随服务端生产构建一并输出至 `dist/`，确保在无源码树的独立运行环境中可加载全部官方专病包与算子沙箱。
 */
function shipOfficialRuntimeAssetsPlugin(): Plugin {
  const packageRoot = import.meta.dirname
  const req = createRequire(import.meta.url)
  return {
    name: 'clinmesh-ship-official-runtime-assets',
    closeBundle() {
      const distDir = resolve(packageRoot, 'dist')
      for (const relativeDir of ['disease-packs', 'hospital-overlays', 'drizzle'] as const) {
        const sourceDir = resolve(packageRoot, relativeDir)
        if (!existsSync(sourceDir)) continue
        const targetDir = resolve(distDir, relativeDir)
        rmSync(targetDir, { force: true, recursive: true })
        cpSync(sourceDir, targetDir, { recursive: true })
      }
      const hospitalPackTarget = resolve(distDir, 'data/hospital-packs')
      mkdirSync(dirname(hospitalPackTarget), { recursive: true })
      cpSync(resolve(packageRoot, '../../data/hospital-packs'), hospitalPackTarget, { recursive: true })
      const quickJsWasmSource = req.resolve('quickjs-wasi/quickjs.wasm')
      copyFileSync(quickJsWasmSource, resolve(distDir, 'quickjs.wasm'))
      for (const path of OFFLINE_RUNTIME_ASSET_PATHS) {
        const target = resolve(distDir, path)
        mkdirSync(dirname(target), { recursive: true })
        cpSync(resolve(packageRoot, '../..', path), target)
      }
    },
  }
}

export default defineConfig({
  define: {
    __CLINMESH_PRODUCTION_BUILD__: 'true',
  },
  plugins: [shipOfficialRuntimeAssetsPlugin()],
  build: {
    emptyOutDir: true,
    outDir: 'dist',
    ssr: true,
    target: 'node22',
    rollupOptions: {
      external: [
        'better-sqlite3',
        'ws',
        'undici',
        /^undici(?:\/|$)/,
        'pdfjs-dist',
        /^pdfjs-dist(?:\/|$)/,
        '@cornerstonejs/codec-openjpeg',
        /^@cornerstonejs\/codec-openjpeg(?:\/|$)/,
        'pino',
        /^pino(?:\/|$)/,
        'typescript',
        /^@duckdb\//,
        /^@earendil-works\/pi-ai(?:\/|$)/,
        /^@struktoai\/mirage-(?:core|node|pi-durable)(?:\/|$)/,
        '@medical-spatial/host',
        /^@medical-spatial\//,
        'quickjs-wasi',
        /^quickjs-wasi(?:\/|$)/,
      ],
      input: {
        'database-cli': 'src/database-cli.ts',
        'live-init-cli': 'src/live-init-cli.ts',
        'drg-reference-sync': 'src/drg-reference-sync.ts',
        'guideline-prepare': 'src/guideline-prepare.ts',
        'guideline-package': 'src/guideline-package.ts',
        'drg-rules-prepare': 'src/drg-rules-prepare.ts',
        'disease-pack-verifier': 'src/modules/clinical-evidence/infra/disease-pack-trust.ts',
        'disease-pack-exam': 'src/disease-pack-exam.ts',
        'operator-sandbox': 'src/modules/clinical-evidence/infra/operator-sandbox.ts',
        runtime: 'src/runtime.ts',
        index: 'src/index.ts',
      },
      output: {
        entryFileNames: '[name].js',
      },
    },
  },
  ssr: {
    noExternal: true,
  },
})
