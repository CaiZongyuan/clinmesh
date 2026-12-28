# Agent Note: 外置服务端生产打包中的 CJS/资源型运行时依赖并增设制品冒烟门禁

Status: implemented

## Problem

`apps/server/vite.config.ts` 开启 `ssr: { noExternal: true }` 并仅显式外置了 6 组依赖（`better-sqlite3`、`ws`、`@duckdb/*`、`@earendil-works/pi-ai`、`@struktoai/mirage-*` 与 `quickjs-wasi`）。其余依赖 Node 运行时动态 `require()`、配套 Worker 脚本、`.wasm` 文件或 `__filename`/`__dirname` 的包被强行打入 ESM 产物 `apps/server/dist/`，在生产构建直跑模式下触发 4 类真实故障与 1 类潜伏隐患：

1. **`undici`**：内联后内部的 `try { http2 = require("node:http2") } catch { http2 = { constants: {} } }` 与 `require("node:tls")` 在 ESM 中静默失效；开启 `NODE_USE_ENV_PROXY=1` 通过 `ProxyAgent` 连接支持 HTTP/2（ALPN `h2`）的模型接口时立即失败（`http2.connect is not a function`）。
2. **`pdfjs-dist`**：内联后缺失配套 `pdf.worker.mjs`，导致生产直跑下 `validDocument` 校验任何 PDF 均失败，患者端 PDF 报告上传被拒。
3. **`@cornerstonejs/codec-openjpeg`**：内联后缺失配套 `.wasm` 且残留未定义的 `__dirname`，破坏病理切片 JPEG2000 解码。
4. **`typescript`**：内联至 `dist/drg-rules-prepare.js`（膨胀至 ~10 MB）并残留裸 `__filename` 与 `require()`，直接执行该 CLI 即抛出 `ReferenceError` 崩溃。
5. **`pino`**：默认同步输出未触发，但内联后在 transport/worker 路径残留 `__dirname`。

## Decision

1. **在 `apps/server/vite.config.ts` 外置全部上述 CJS / 伴生资产依赖**：
   - 将 `undici`、`pdfjs-dist`、`@cornerstonejs/codec-openjpeg`、`pino`（含各自子路径）与 `typescript` 加入 `rollupOptions.external`，运行期直接加载已安装的原生包（`undici`、`pdfjs-dist`、`@cornerstonejs/codec-openjpeg`、`pino` 均已声明于 `apps/server/package.json` 的 `dependencies`）。
   - 同步更新 `scripts/verify/verify-disease-pack-exam-artifact.ts` 的隔离依赖拷贝清单，覆盖新外置的运行时依赖。
2. **增设静态与动态两层生产制品防回归门禁**：
   - **静态扫描（`scripts/verify/verify-production-artifacts.ts`）**：扫描 `apps/server/dist/**/*.js`（排除 `disease-packs/`），禁止残留裸 `require("...")`、裸 `__dirname`/`__filename` 以及被重新内联的 `undici`、`pdfjs-dist`、`@cornerstonejs/codec-openjpeg`、`typescript` 内部实现。
   - **隔离运行期冒烟（`scripts/verify/verify-runtime-externals-artifact.ts`，接入 `pnpm verify:release-artifacts`）**：在禁止回退源码树的隔离目录中直接执行真实构建产物，验证 `dist/runtime.js` 在 `NODE_USE_ENV_PROXY=1` 下经本地 HTTP `CONNECT` 代理连通纯 HTTP/2（`allowHTTP1: false`）TLS 上游、`pdfjs-dist` 校验最小 1 页 PDF、`@cornerstonejs/codec-openjpeg/decodewasmjs` 初始化 WASM 以及 `dist/drg-rules-prepare.js` 正常进入 CLI 参数解析。
   - 同步在 `apps/server/tests/outbound-proxy-and-sandbox-key.test.ts` 增补纯 HTTP/2 上游代理单测。

关联决策：补充完善[大模型与百炼云语音按 `NODE_USE_ENV_PROXY` 走安全环境代理，并统一沙箱凭据主密钥匹配](../architecture/2026-12-28-outbound-env-proxy-and-sandbox-credential-key.md#decision)在生产构建直跑场景的运行时打包边界。

## Alternatives considered

- **在 `ByokSsrfGuard` 的 `ProxyAgent` 中强制关闭 HTTP/2（`allowH2: false`）**：只能掩盖 `undici` 的 `http2.connect` 报错，无法修复 `undici` 内部的 `require("node:tls")`、`pdfjs-dist` 缺失 `pdf.worker.mjs`、`codec-openjpeg` 缺失 WASM 及 `drg-rules-prepare.js` 启动崩溃，且牺牲了 HTTP/2 多路复用能力。
- **在 Vite 产物顶部注入全局 `createRequire` 与 `__dirname`/`__filename` polyfill**：仍无法补齐 `pdfjs-dist` 的 `pdf.worker.mjs` 和 `codec-openjpeg` 的 `.wasm` 伴生文件，还会保留约 12 MB 不必要的三方内联体积，掩盖打包边界退化。

## Consequences

- `apps/server/dist/` 彻底消除裸 `require()` 与 `__dirname`/`__filename` 泄漏，`dist/drg-rules-prepare.js` 从约 10 MB 降至约 29 KB，服务端构建耗时明显缩短。
- 生产直跑环境须保留 `apps/server/package.json` 已声明的运行时依赖（`undici`、`pdfjs-dist`、`@cornerstonejs/codec-openjpeg`、`pino` 等，常规 `pnpm install` 已安装）；`dist/drg-rules-prepare.js` 仍面向维护者／离线制包环境（依赖开发态 `typescript`）。
- `pnpm verify:prod-artifacts` 与 `pnpm verify:release-artifacts`（及 CI `release-artifacts`）将持续拦截同类依赖内联退化。
