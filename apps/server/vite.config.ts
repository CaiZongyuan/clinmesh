import { defineConfig } from 'vite'

export default defineConfig({
  define: {
    __CLINMESH_PRODUCTION_BUILD__: 'true',
  },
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
