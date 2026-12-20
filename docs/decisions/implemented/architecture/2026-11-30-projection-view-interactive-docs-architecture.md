# Agent Note: 面向开发者的 12 类确定性 Projection View 与单遍组合文档门户架构

Status: implemented

## Problem

在完成首期唯一事实源、三上下文词表与 Rspress 文档门户后（参见 [唯一事实源、多上下文词表与交互门户架构](2026-11-29-interactive-docs-ontology-portal.md)），公开文档门户仍存在四类开发者理解与维护瓶颈：

1. **大量核心知识停留在纯文字墙或平铺列表**：三上下文 127 个术语、`hisOperationCatalog` 225 项规范操作、80+ 篇已落地架构决策（ADR）、`docs/architecture/` 机制长文与 `docs/ROADMAP.md` 缺少针对内容形态定制的结构化可视化，开发者难以在业务语义、契约接口与代码实现间建立心智模型。
2. **业务与技术缺乏跨层跳转枢纽**：术语、业务对象（M1）、业务动作（M2）、门禁规则（M3）、Operation、代码模块、ADR 与公开文档页彼此孤立，缺少统一实体索引与双向反链。
3. **默认文档窄栏限制交互密度**：Rspress 默认文档页保留右侧 268px 目录栏与 1000px 正文上限，导致服务蓝图、三栏 Storybook 工作台与分面树 API 参考被过度挤压。
4. **多视图重复解析风险高**：若每个可视化页面各自扫描 Markdown、YAML 与源码目录，不仅构建产物易漂移，也会让后续 Coding Agent 维护成本失控。

## Decision

采用按内容类型确定性派生的 **Projection View** 架构（术语定义见 [系统与智能体协作词汇表](../../../glossaries/system-agent/GLOSSARY.md)），经 12 类内容 × 4 变体共 48 个一次性交互原型对照评审（原始对照集完整归档于独立只读分支 `prototype/issue-618-docs-visualizations`，不合入主干）后，正式收敛为以下 12 个生产级结构化视图与统一工程骨架：

1. **12 类内容 → 默认 Projection View 映射（全部落位现有 6 个顶栏分区，保持既有 URL 与锚点兼容）**：
   - `/docs/`：**系统地图与文档入口（1A）**（[`system-map-home.tsx`](../../../../apps/docs/src/components/views/system-map-home.tsx)），以 4 层架构拓扑 + 门诊业务主干 + 可拖拽检查器 + 全站目录树 Drawer 作为研发首页。
   - `/docs/entities`：**统一实体枢纽与双向反链（2B）**（[`entity-hub.tsx`](../../../../apps/docs/src/components/views/entity-hub.tsx)），Wiki 风格聚合 8 类实体、分组出链/反链、一跳局部 SVG 迷你图与面包屑回溯，支持 `?entity=` 深链。
   - `/docs/glossary`：**三上下文词典索引（3A）**（[`glossary-directory.tsx`](../../../../apps/docs/src/components/views/glossary-directory.tsx)），可调双栏上下文/小节 Tree + 术语卡片流 + 醒目 `Avoid` 反模式条 + 公开文档/本体反链，保留原有 4 篇词表路由不断链。
   - `/ontology/`：**业务对象与生命周期状态机（4C）**（[`object-lifecycle-view.tsx`](../../../../apps/docs/src/components/views/object-lifecycle-view.tsx)），默认以可交互 SVG 状态机展示 M1 状态流转、M5 授权、M3 门禁、ME 事件与 Operation 绑定，并以 `SegmentedControl` 无缝保留既有 [`ObjectExplorer`](../../../../apps/docs/src/components/object-explorer.tsx) 关系图视角。
   - `/workflows/`：**现场普通门诊全链路服务蓝图（5B）**（[`workflow-blueprint.tsx`](../../../../apps/docs/src/components/views/workflow-blueprint.tsx)），8 阶段 × 5 架构泳道矩阵对齐岗位、UI、Operation、对象状态与门禁，显式分隔 Encounter 完诊与 Scenario Run 收敛，并保留可折叠 Mermaid 总览。
   - `/agent/operations`：**HIS Operation 分面树与契约参考（6B）**（[`operations-reference.tsx`](../../../../apps/docs/src/components/views/operations-reference.tsx)），三层业务域/资源/操作 Tree + Scalar 双栏契约详情、Zod 字段树与 CLI/合成载荷参考。
   - `/architecture/`：**分层系统架构剖面与边界校验（7B）**（[`architecture-layered.tsx`](../../../../apps/docs/src/components/views/architecture-layered.tsx)），五层建筑纵剖面 + 动态依赖穿越线 + 6 条 `packages/AGENTS.md` 边界规则实时扫描结果 + Planned 叠加开关。
   - `/architecture/mechanisms/command-pipeline`：**受控 Command 机制五维拆解（8C）**（[`command-mechanism-view.tsx`](../../../../apps/docs/src/components/views/command-mechanism-view.tsx)），概念图 / Mermaid 时序 / 真实 Drizzle SQLite DDL / 六类失败恢复矩阵 / 源码测试地图五标签页，并在 `fhir-and-commands.md`、`storage.md`、`security-and-reliability.md` 页首自动注入直达横幅。
   - `/architecture/decisions/`：**架构决策演进时间线（9A）**（[`decisions-timeline.tsx`](../../../../apps/docs/src/components/views/decisions-timeline.tsx)），按月度里程碑展开全部已落地 Agent Notes 的问题、决议、取舍与后果，并直连 6 篇精选全文页。
   - `/ui/`：**临床组件交互工作台（10C）**（[`design-workbench.tsx`](../../../../apps/docs/src/components/views/design-workbench.tsx)），三栏 IDE 式工作台实时扫描全部 `@clinmesh/ui` 与复用 `@clinmesh/web` 临床组件，支持亮暗画布、多视口、三档字号、实时 Props 调参与 JSX 复制。
   - `/agent/traces`：**Agent 评测轨迹瀑布分析（11A）**（[`benchmark-waterfall.tsx`](../../../../apps/docs/src/components/views/benchmark-waterfall.tsx)），基于修复后的 [`WaterfallBar`](../../../../packages/ui/src/components/waterfall.tsx)（对齐 `@ui-sdk/core/waterfall` 的 `--waterfall-start` / `--waterfall-size` 百分比变量并支持分段子元素）剖析逐轮 TTFT、工具调用、QuickJS 嵌套与真值断言。
   - `/docs/roadmap`：**演进主题时间线（12B）**（[`roadmap-timeline.tsx`](../../../../apps/docs/src/components/views/roadmap-timeline.tsx)），以居中「Current Mainline」分界碑硬切分左侧真实已落地 ADR 与右侧 `ROADMAP.md` 规划轨道，并在下方完整保留原 `ROADMAP.md` 正文与锚点。

2. **单遍组合提取管线与零重复解析**：[`apps/docs/scripts/extractors/index.ts`](../../../../apps/docs/scripts/extractors/index.ts) 将提取器分为叶子层（词表、已落地 ADR、Operation、架构边界、Command DDL、UI 源码扫描、脱敏 Benchmark、工作流蓝图）与组合层（首页系统地图、演进路线图、统一实体枢纽）。每类事实源只解析一次；[`project-doc-site.ts`](../../../../apps/docs/scripts/project-doc-site.ts) 通过声明式 `INTERACTIVE_TEMPLATE_SPECS` 动态计算相对路径并生成薄壳 MDX，避免手工维护散落模板。统一实体索引直接检索已有的 `domain` 元数据，省去重复关键词；实体与关系保持完整，紧凑体积门禁不因内容增长而放宽。

3. **共享壳层、宽屏无 CLS 布局与 WebMCP Agent-Ready**：全部交互视图统一包裹在 [`PortalShell`](../../../../apps/docs/src/components/portal/portal-shell.tsx) 内，通过 `.rp-not-doc` 隔离 `.rp-doc` 排版侵入，利用 `:root:has(.clinmesh-portal-wide)` 与 `outline: false` 保留左侧导航栏同时回收右侧 268px 空目录列（支持超宽工作台一键全宽展开），并在浏览器端通过 [`mountWebMcpBridge`](../../../../packages/ui/src/lib/webmcp.ts) 单例挂载 `@ui-sdk/react/agent` 的 `createAgent` + `registerTools` 只读安全桥接，使外部浏览器 Agent 可直接枚举与操控门户交互控件。

4. **受控公开白名单与强制脱敏门禁**：在 [`public-manifest.ts`](../../../../apps/docs/public-manifest.ts) 中新增 `SANITIZED_PUBLIC_DATA_SOURCES`：
   - ADR 时间线仅扫描 `docs/decisions/implemented/**`，对每条路径执行 `isForbiddenPublicSource` 断言并剥离指向 `proposed/`、`rejected/`、`memory/` 等私密路径的引用；
   - Benchmark 轨迹提取器强制剥离 `finalAnswerFull`、`finalAnswerPreview`、`humanEdited*Value`，正则脱敏全部隐藏病例真值与关联病种字面量，且在返回前对照 `FORBIDDEN_OUTPUT_PATTERNS` 自检阻断；[`verify-docs-dist.ts`](../../../../apps/docs/scripts/verify-docs-dist.ts) 对全部 16 条必选静态路由与构建产物执行全量防泄露扫描。

5. **Agent 维护指南**：新增 [`apps/docs/AGENTS.md`](../../../../apps/docs/AGENTS.md) 明确 3 层架构、改动映射表与不变量，配合单遍提取器使新增术语、ADR、Operation 或组件在下次构建时自动反映到所有关联视图。

## Alternatives considered

1. **采用图谱优先方案（对象关系图、术语力导图、决策关系图、探索画布）**：在 48 变体原型对比中，高节点数图谱在小屏与深链定位场景信噪比低于结构化视图（分面树、分层剖面、服务蓝图、状态机与时间线），因此仅在 `/ontology/` 保留既有 `ObjectExplorer` 作为第二视角，主视图全面采用高可读结构化工程视图。
2. **使用无侧栏 `pageType: custom` 全屏应用化页面**：虽然能释放最大宽度，但会割裂门户统一侧栏导航与文档/交互页之间的心智连续性；最终选择保留左侧导航栏 + CSS `:has(.clinmesh-portal-wide)` 回收右侧空白列 + 复杂工作台按需「全宽展开」。
3. **继续仅公开 6 篇精选 ADR 且完全隐藏 Benchmark 评测数据**：无法支撑开发者理解系统演进脉络与 Agent 评测工具路径；改为全量投影已落地 `implemented` ADR（严禁 `proposed`/`rejected`）与经强制脱敏审计的 Benchmark 轨迹，并由单测与 `verify-docs-dist` 双重守门。
4. **把一次性原型直接提升为生产代码**：原型提取器包含全部 4 变体的冗余结构和手工矩阵（部分单文件超过 1,500 行），直接合入会制造严重维护债务；本次已剪除未选变体数据与重复解析，并按单模块职责拆分且补齐独立单元测试。

## Consequences

- **正向收益**：开发者可在单一静态门户内完成「系统地图 → 业务对象状态机 → 门诊服务蓝图 → Operation 契约 → 分层架构与 Command 机制 → 已落地 ADR → 真实组件工作台 → 脱敏评测瀑布」全链路钻取，并经统一实体枢纽与双向反链自由跳转；新增内容自动同步多视图，显著降低人工与 Coding Agent 维护成本；同步修复了 [`waterfall.tsx`](../../../../packages/ui/src/components/waterfall.tsx) 长期潜伏的 CSS 变量名缺陷。
- **权衡与约束**：`.generated/data/` 新增 11 份结构化 JSON（均按需打包到对应页面 chunk，不进入首页初始 bundle）；Benchmark 轨迹仅展示真实存在的轮次/工具耗时而不伪造 wall-clock 绝对时刻；`docs/decisions/proposed/`、`docs/memory/`、`docs/research/`、`docs/postmortem/` 继续严格隔离在公开站之外。
- **验证要求**：修改提取器或视图后须运行 `pnpm --filter @clinmesh/docs test`、`pnpm --filter @clinmesh/docs typecheck`、`pnpm docs:check`（覆盖 `verify:docs`、`verify:agent-notes`、`verify:ontology`、`docs:build` 与 `verify:docs-dist`）及 `pnpm test:docs`（`/clinmesh/` 子路径零外部网络 E2E）。
