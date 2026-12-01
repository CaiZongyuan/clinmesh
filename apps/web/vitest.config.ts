import { configDefaults, defineConfig } from 'vitest/config'
import { chartUmdRawPlugin } from './vite.config.ts'

export default defineConfig({
  plugins: [chartUmdRawPlugin()],
  test: {
    exclude: [...configDefaults.exclude, '**/*.browser.test.ts', 'e2e/**'],
    setupFiles: ['./src/test-setup.ts'],
  },
})
