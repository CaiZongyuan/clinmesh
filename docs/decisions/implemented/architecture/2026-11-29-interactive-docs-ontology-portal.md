# Agent Note: 三上下文词汇表、解耦业务本体套件与交互式文档门户

Status: implemented

## Problem

ClinMesh 在剥离 DSH 宿主、闲置多端壳与旧 VitePress 文档站并落地 `@ui-sdk/react` + `pi-durable` 临床助手后，文档与领域建模暴露出四类结构性缺口：第一，原有单一 `CONTEXT.md` 把中国公立医院业务术语、仿真评测机制与系统／智能体实现混排在同一命名空间，导致临床讨论与技术实现边界模糊；第二，纯自然语言 Markdown 架构文档难以被机器直接校验，实体关系、状态跃迁、`Business Action`、事件驱动 `Automation` 与完整 `Authorization Policy` 缺少与代码解耦的形式化真源；第三，旧 VitePress 站点仅能静态展示纯文本，无法复用项目真实 `@clinmesh/ui` 组件或交互探索领域知识图谱；第四，若把在线合同演练直接连到真实后端或模型，将引入认证、数据库副作用与外部模型不确定性，无法在静态公开文档站点稳定运行。本架构决策支撑 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618) 的文档与本体基础设施升级。

## Decision

建立“三上下文词汇表 + 解耦业务本体套件 + 白名单投影的 Rspress 交互式文档门户 + 确定性合同演练场”四层架构：

1. **三上下文 `GLOSSARY-MAP.md` 拆分**：移除根目录单一 `CONTEXT.md`，改为根目录 [Glossary Map](../../../../GLOSSARY-MAP.md) 索引三个严格解耦的上下文词汇表——[医院业务域](../../../glossaries/clinical-his/GLOSSARY.md)（纯医疗业务语言，新增 `Business Action`、`Automation`、`Authorization Policy`，零技术框架与仿真实现词）、[仿真与评测域](../../../glossaries/simulation/GLOSSARY.md)（合成病例、`Case Truth`、`Reveal Policy`、公开素材与 `Evaluation Subject`）与[系统与智能体协作域](../../../glossaries/system-agent/GLOSSARY.md)（`Actor`、`Command`、`Clinician Assistant` 原位协作及 `Ontology Suite`、`Implementation Binding`、`Public Manifest`）。同步增设[医院业务全景](../../../BUSINESS.md)、[数据架构与素材边界](../../../DATA.md)与唯一允许登记 `planned` 方向的[演进路线图](../../../ROADMAP.md)。
2. **`ontology-plus` 无损兼容 YAML 套件、独立 `Implementation Binding` 与自包含 `packages/ontology/`**：采用 11 类正交业务模型组织业务语义（首个纵向切片为门诊闭环 `docs/ontology/outpatient/`），模型正文只表达医院业务语义，绝不硬编码 HTTP 路由、表名或源码路径；所有到真实 `hisOperationCatalog`、FHIR 资源、前端组件与源码锚点的映射集中放在独立 `bindings` 声明中，重构代码实现只改绑定不动业务语义。解析、图谱索引与跨模型校验收敛在自包含、无后端运行时依赖的 `packages/ontology/`，由 `pnpm verify:ontology` 作为独立门禁校验。
3. **Rspress 交互式文档门户与真实组件复用**：以 Rspress 替代已移除的 VitePress 构建 `apps/docs`，由 `apps/docs/public-manifest.ts`（`Public Manifest`）唯一声明允许公开投影的文档页面、本体切片与素材白名单，隔离未公开内部资料与本地只读 `references/`；文档交互视图直接复用 `@clinmesh/ui` 真实视觉原语与 `@clinmesh/ontology` 数据查询层，消除文档站与产品界面的双套样式漂移。
4. **`ActionPlayground` 确定性合同验证样例边界**：门户内置的 `ActionPlayground` 仅在浏览器端对经过构建期 Zod Schema 校验与 Vitest 合同回归测试钉死的合成演练样例执行静态确定性回放，直观呈现操作元数据、前置条件、Before/After 状态差异、业务规则阻断与回执恢复语义；严禁在前端重造平行业务状态机，也严禁连接真实后端 API、SQLite 或外部 AI 模型，保证公开静态站点零服务端依赖、零数据副作用与 100% 可复现。

## Alternatives considered

- **继续在单一 `CONTEXT.md` 内追加术语**：虽省去迁移入站链接成本，但医疗业务语言持续被框架与仿真术语稀释，无法直接对接与实现解耦的 `Ontology Suite` 语义校验。
- **从代码自动反向生成全部本体模型（Code-first 生成）**：会把当前单体实现细节、临时兼容字段和传输协议耦合进业务模型，一旦重构服务端或拆出跨语言服务，业务本体随之失真；采用业务语义先行加独立 `Implementation Binding` 可保持语义长期稳定。
- **沿用 VitePress 并行维护一套文档专用 Vue 展示组件**：需要维护与 React 19 / `@ui-sdk/react` 割裂的第二套前端栈，无法直接复用 `@clinmesh/ui` 真实组件与主题 Token；选择 React 生态的 Rspress 可零桥接复用产品组件库。
- **让文档站的 `ActionPlayground` 连接演示后端或沙箱数据库**：会为公开静态站点引入运维、鉴权、并发污染与限流风险；限定为纯前端确定性合同验证样例既能直观验证业务契约，又保持完全静态部署。

## Consequences

- 全仓领域术语按医院业务、仿真评测与系统智能体清晰分层，业务与工程沟通统一通过 `GLOSSARY-MAP.md` 定位；后续横向扩展住院、药事、收费与 DRG 本体切片可直接复用门诊切片的 `ontology-plus` 与独立 `bindings` 约定。
- 文档质量门禁由 `pnpm verify:docs`、`pnpm verify:agent-notes`、`pnpm verify:ontology` 与 `pnpm docs:check` 共同守卫；增删或移动公开文档与本体切片时须同步更新 `apps/docs/public-manifest.ts` 与全仓入站链接。
- `ActionPlayground` 明确不替代真实端到端 HIS 演示；需要体验完整多岗位闭环或智能体协作的用户仍从[部署指南](../../../guides/deployment.md)启动真实 Node.js + SQLite 实例。
