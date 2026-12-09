import { cpSync, existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import serverPackage from './package.json' with { type: 'json' }

/**
 * 将官方内置 v2 专病包与医院基础层配置随服务端生产构建一并输出至 `dist/`，
 * 确保在无源码树的独立运行环境中可加载全部官方专病包。
 */
function shipOfficialRuntimeAssetsPlugin(): Plugin {
  const packageRoot = import.meta.dirname
  return {
    name: 'clinmesh-ship-official-runtime-assets',
    closeBundle() {
      const distDir = resolve(packageRoot, 'dist')
      for (const relativeDir of ['disease-packs', 'hospital-overlays'] as const) {
        const sourceDir = resolve(packageRoot, relativeDir)
        if (!existsSync(sourceDir)) continue
        const targetDir = resolve(distDir, relativeDir)
        rmSync(targetDir, { force: true, recursive: true })
        cpSync(sourceDir, targetDir, { recursive: true })
      }
    },
  }
}

export default defineConfig({
  define: {
    __CLINMESH_PRODUCTION_BUILD__: 'true',
    __CLINMESH_PLATFORM_VERSION__: JSON.stringify(serverPackage.version),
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
        /^@duckdb\//,
        /^@earendil-works\/pi-ai(?:\/|$)/,
        /^@struktoai\/mirage-(?:core|node|pi-durable)(?:\/|$)/,
      ],
      input: {
        'database-cli': 'src/database-cli.ts',
        'disease-pack-check': 'src/disease-pack-check.ts',
        'live-init-cli': 'src/live-init-cli.ts',
        'drg-reference-sync': 'src/drg-reference-sync.ts',
        'guideline-prepare': 'src/guideline-prepare.ts',
        'guideline-package': 'src/guideline-package.ts',
        'drg-rules-prepare': 'src/drg-rules-prepare.ts',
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
