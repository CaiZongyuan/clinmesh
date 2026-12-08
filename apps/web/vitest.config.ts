import { configDefaults, defineConfig } from 'vitest/config'
import { chartUmdRawPlugin, uiSdkWebBundleRawPlugin } from './vite.config.ts'

export default defineConfig({
  plugins: [chartUmdRawPlugin(), uiSdkWebBundleRawPlugin()],
  test: {
    // Web 单测多为包含完整表单/弹窗 userEvent 交互的 jsdom 闭环，CI 与 docs 并发执行时默认 5 秒易偶发超时。
    testTimeout: 15_000,
    exclude: [...configDefaults.exclude, '**/*.browser.test.ts', 'e2e/**'],
    setupFiles: ['./src/test-setup.ts'],
  },
})
