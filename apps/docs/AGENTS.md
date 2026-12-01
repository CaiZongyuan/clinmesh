# AGENTS.md — Interactive Docs Portal (`apps/docs`)

补充根 [`AGENTS.md`](../../AGENTS.md) 与 [`docs/AGENTS.md`](../../docs/AGENTS.md)，适用于 `apps/docs/`（Rspress 2 + React 19 + Tailwind 4 + `@clinmesh/ui`）。本门户是仓库唯一事实源的确定性 **Projection View**，绝不拥有独立业务真相。

## 架构速览（3 层单一真源）

1. **公开白名单与路由注册**：[`public-manifest.ts`](public-manifest.ts) 是公开 Markdown 页面（`PUBLIC_DOC_PAGES`）、交互式 Projection View（`INTERACTIVE_PORTAL_PAGES`）、受控脱敏数据源（`SANITIZED_PUBLIC_DATA_SOURCES`）与禁止泄露门禁（`FORBIDDEN_PUBLIC_PREFIXES` / `FORBIDDEN_OUTPUT_PATTERNS`）的唯一注册表；[`rspress.config.ts`](rspress.config.ts) 仅从中自动派生侧栏。
2. **单遍组合提取管线**：[`scripts/extractors/index.ts`](scripts/extractors/index.ts) 按拓扑顺序调用所有提取器并输出确定性 JSON 至 `.generated/data/`。每类事实源只由对应叶子提取器解析一次（词表、已落地 ADR、Operation Catalog、架构包边界、SQLite DDL 机制、UI 组件源码、脱敏 Benchmark 轨迹、门诊工作流蓝图）；组合提取器（首页系统地图、演进路线图、统一实体枢纽）只消费上游结构化输出，严禁重复扫盘或二次解析 Markdown。
3. **投影视图与共享壳层**：[`scripts/project-doc-site.ts`](scripts/project-doc-site.ts) 中的 `INTERACTIVE_TEMPLATE_SPECS` 声明每个模板对应的 `.generated/data/*.json` 与 `src/components/views/*.tsx` 入口并动态计算相对导入路径；所有视图包裹在 [`PortalShell`](src/components/portal/portal-shell.tsx) 内（统一处理 `.rp-not-doc` 排版隔离、宽屏布局与全宽展开、锁定提交溯源条及 WebMCP `mountWebMcpBridge` 挂载），跨页深链统一使用 [`portal-routes.ts`](src/lib/portal-routes.ts) 与 [`PortalLink`](src/components/portal/portal-link.tsx)。

## 维护手册（改什么 → 动哪里 → 跑什么）

| 你的改动 | 必须同步的位置 | 必跑验证 |
| --- | --- | --- |
| 新增／修改术语、本体对象、Operation、已落地 ADR、UI 组件或 `ROADMAP.md` | **无需修改门户代码**；所有提取器在构建期自动吸收最新事实 | `pnpm docs:check` |
| 新增一类交互式 Projection View | 在 `scripts/extractors/` 新增单一提取器并接入 [`extractors/index.ts`](scripts/extractors/index.ts) → 在 `src/components/views/` 新增视图（包裹 `PortalShell`）与同目录 `*.test.tsx` → 在 [`public-manifest.ts`](public-manifest.ts) 注册路由、在 [`project-doc-site.ts`](scripts/project-doc-site.ts) 补 `INTERACTIVE_TEMPLATE_SPECS`、在 [`verify-docs-dist.ts`](scripts/verify-docs-dist.ts) 补必选 HTML 路由 | `pnpm --filter @clinmesh/docs test && pnpm docs:check && pnpm test:docs` |
| 调整某个已有视图的交互或布局 | 只改 `src/components/views/<view>*` 与同目录单测；若新增跨页查询参数同步 [`portal-routes.ts`](src/lib/portal-routes.ts) | `pnpm --filter @clinmesh/docs typecheck && pnpm --filter @clinmesh/docs test` |
| 扩展公开数据边界或脱敏规则 | 同步 [`public-manifest.ts`](public-manifest.ts)（`SANITIZED_PUBLIC_DATA_SOURCES` / `FORBIDDEN_OUTPUT_PATTERNS`）、对应提取器自检与 [`docs/AGENTS.md`](../../docs/AGENTS.md) | `pnpm docs:check` |

## 硬性不变量

- **严格公开隔离**：严禁投影 `FORBIDDEN_PUBLIC_PREFIXES`（含 `docs/decisions/proposed/`、`docs/decisions/rejected/`、`docs/memory/`、`docs/research/`、`docs/postmortem/` 与私有素材）。Benchmark 提取器必须剥离模型长回复原文与隐藏病例真值字面量，并在返回前对照 `FORBIDDEN_OUTPUT_PATTERNS` 自检。
- **确定性与零外部网络**：所有提取数组须使用 locale 无关码位排序，保证连续运行两次生成字节完全一致；所有视图必须纯前端零外部 API 请求运行（GitHub Issue 与源码锚点只生成静态链接）。
- **SSR 安全与样式隔离**：模块顶层与 render 期间不访问 `window` / `document` / `localStorage`（仅放 `useEffect` 与事件回调），客户端视图对 `scripts/extractors/*` 仅使用纯 `import type`（禁止值导入引入 `node:*`），React Flow 与 Mermaid 走 `BrowserOnly`；样式仅使用 `@clinmesh/ui` 语义 Token，亮/暗主题均须清晰可读。
- **站内链接契约**：所有站内跳转使用 `PortalLink` + 相对 base 路径（如 `/docs/entities`），禁止硬编码 `/clinmesh/` 前缀；源码外链统一走 `SourceLink` 锁定构建提交 SHA。
- **Agent-Ready 控件纪律**：每个交互控件（按钮、开关、页签、树节点、输入框）提供清晰唯一的可见文本或 `aria-label`，确保 `PortalShell` 自动挂载的 WebMCP `snapshot` / `query` / `act` 可稳定寻址。
- **勿编辑生成目录**：`.generated/`、`.cache/`、`.dist/` 均由构建脚本全量覆盖，永不手改或提交。

## Verification

- 单元与提取器确定性/防泄露测试：`pnpm --filter @clinmesh/docs test`
- 严格类型检查：`pnpm --filter @clinmesh/docs typecheck`
- 全量文档、Agent Note、本体、静态构建与产物防泄露扫描：`pnpm docs:check`
- `/clinmesh/` 子路径零网络浏览器端到端验证：`pnpm test:docs`
