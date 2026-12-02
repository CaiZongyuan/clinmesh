import { configDefaults, defineConfig } from 'vitest/config'
import { chartUmdRawPlugin, uiSdkWebBundleRawPlugin } from './vite.config.ts'

export default defineConfig({
  plugins: [chartUmdRawPlugin(), uiSdkWebBundleRawPlugin()],
  test: {
    exclude: [...configDefaults.exclude, '**/*.browser.test.ts', 'e2e/**'],
    setupFiles: ['./src/test-setup.ts'],
  },
})
