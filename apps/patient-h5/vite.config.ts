import { defineConfig } from 'vite'

export default defineConfig({
  base: '/p/',
  build: { manifest: true },
  plugins: [{
    name: 'patient-module-inventory',
    generateBundle(_, bundle) {
      const inventory: Record<string, string[]> = {}
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue
        inventory[output.fileName] = Object.keys(output.modules).map(id =>
          id.replaceAll('\\', '/').replace(/^.*\/node_modules\//, '').replace(/^.*\/(apps|packages)\//, '$1/'))
      }
      this.emitFile({ type: 'asset', fileName: '.vite/modules.json', source: JSON.stringify(inventory) })
    },
  }],
})
