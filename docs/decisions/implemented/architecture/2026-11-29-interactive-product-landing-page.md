# Agent Note: 面向业务与医院方的交互式产品 Landing Page 架构与研发蓝图分流

Status: implemented

## Problem

在 [Issue #618](https://github.com/CaiZongyuan/clinmesh/issues/618) 建立 Rspress 交互式文档门户后，根路由 `/` 最初承担的是面向研发者的系统蓝图索引（展示 M1/M2/M3 对象统计、Operation Catalog 计数与研发角色路径）。面向非技术业务方、投资人与医院管理／临床负责人展示 ClinMesh 产品价值时，原首页暴露出四类问题：第一，首屏信息以架构统计与技术术语为主，未直观呈现医生、护士、药师、收费员与 Agent 在同一仿真医院中的协作因果；第二，未能通过结构化临床 UI、零门槛 Agent 试玩与可复现评测让访问者在 60 秒内看懂产品差异；第三，若为追求生动演示而在公开静态页面引入真实后端、真实医学影像像素或复制一套 HIS 状态机，将破坏静态文档门户零服务端依赖、零患者／影像像素泄露与唯一事实源原则；第四，直接替换根路由而不妥善迁移研发索引会损害开发团队查阅文档的既有入口。

首个版本采用滚动驱动的 2.5D 等轴测医院影片（约 6 屏滚动劫持）加五段高密度卡片，评审认为视觉效果差：衬线／等宽混排、术语与徽标过密、首屏缺少可直接上手的交互。本决策支撑 [Issue #620](https://github.com/CaiZongyuan/clinmesh/issues/620)（源自 [Issue #619](https://github.com/CaiZongyuan/clinmesh/issues/619)）。

## Decision

升级既有 `apps/docs`（Rspress 2 + React 19 + Tailwind CSS 4 + `@clinmesh/ui`）根路由 `/` 为面向业务、投资人与医院方的产品 Landing Page，同时将原研发系统蓝图完整迁移至 `/docs/`：

1. **视觉与叙事按参考站点分工**：整体 UI/UX 以 ElevenLabs 为主参考（大留白、无衬线大标题、黑色胶囊按钮、渐变光球、亮／暗主题），页面依次为——① 首屏即用的医疗 Agent 任务试玩（门诊接诊／开单把关／出院结算三选一，运行后逐步展示读档、工具、草稿与门禁轨迹，由访客扮演医生原位批准或驳回，并显示跨岗位结果与评测结论）；② 医院业务链路滚动条与关键数字；③ Liveblocks 式协作窗（五个岗位的实时光标、在线头像、共享就诊状态表、实时活动流与岗位视角只读隔离）；④ Thesys 式结构化数据 Bento（患者概览、检验报告、肌钙蛋白趋势、示意 CT、临床提示、费用与 DRG，并可切换到「普通聊天回答」对照）；⑤ Cartesia 式深色动态系统模型（合成患者 → 临床业务环境 ↔ Agent → 操作反馈 → 评测的信号流 SVG、节点详情与同病例双轨评测重置）；⑥ 本地部署 CTA 与页脚研发分流。不使用滚动劫持，所有动画遵循 `prefers-reduced-motion`。
2. **双入口分流（业务首页 `/` 与研发总览 `/docs/`）**：原根路由的构建指标、交互探索器卡片、系统支柱与研发角色阅读路径沉淀为独立组件 `DocsPortalIndex` 挂载于 `/docs/`，页脚保留「文档总览与研发指标」等研发入口。
3. **复用真实临床组件而非双套状态机**：数据 Bento 直接从 `@clinmesh/web` 导入真实门诊组件（`PatientBanner`、`PatientVitals`、`OutpatientOrderGateGuidance` 与 `resolveOutpatientOrderPrerequisiteGate`）配合 `@clinmesh/ui` 语义 Token 渲染；Landing Page 不复制任何后端 Command 状态机或门禁判断逻辑，所有静态演示剧本统一收口在 `apps/docs/src/components/landing/landing-fixtures.ts` 并经 Zod 严格校验（含协作节拍对全部岗位与状态行的穷尽覆盖、系统模型连线的节点引用校验），与主产品 UI 及三上下文词汇表保持一致。
4. **纯前端零网络、零真实像素与真相隔离边界**：所有交互、动画与同病例重置均在浏览器端基于确定性合成 Fixture 执行，严禁发起任何后端 API、外部 CDN、Web 字体或大模型调用。影像展示严格采用纯矢量 SVG 示意并显式标注「合成示意 · 非真实影像」，严禁将 `imaging-assets/` 或 `pathology-assets/` 像素纳入 Git 或 `apps/docs/.dist`；任何 Fixture 键名与文案均接受 `apps/docs/public-manifest.ts` 的 `FORBIDDEN_OUTPUT_PATTERNS` 门禁扫描，杜绝 `caseTruth`、`hiddenFact` 或本机路径泄露。
5. **已实现能力与规划方向显式分层**：系统模型节点与评测区通过状态徽标区分「已交付」（合成患者、医院内核、Agent 受控操作、门禁与审计、洁净世代重置）与「演进中」（自动化评测 Runner、评分体系与 [演进路线图](../../../ROADMAP.md) 登记的可插拔专病平台 `#553`），评测轨迹明确标注为合成示意、非真实模型跑分。

## Alternatives considered

- **另起独立前端项目部署营销落地页**：会引入第二套构建链、域名与设计 Token 维护成本，且难以零桥接复用 `@clinmesh/web` 真实门诊组件与 `@clinmesh/ui` 语义样式；直接升级既有 `apps/docs` 根路由并把研发索引迁至 `/docs/` 能共享同一 Rspress 静态构建与门禁流水线。
- **保留滚动驱动的 2.5D 等轴测医院影片作为首屏**：叙事完整但需要约 6 屏滚动劫持才能看完，信息密度低、空房间盒体难以传达岗位与 Agent 的行为，且首屏没有可直接操作的交互；改为首屏任务试玩加独立协作窗后，访问者无需滚动即可体验一个代表性 Agent 任务。
- **在首页接入真实演示后端或嵌入真实去标识 DICOM/WSI 截图**：静态公开门户一旦依赖外部后端会带来鉴权、数据污染与可用性风险；而去标识公开影像与病理像素按仓库红线禁止进入 Git 与公开构建产物，采用纯前端确定性 Fixture 与 SVG 示意组件可在零合规风险下传达多模态能力。
- **仅使用静态图文卡片或录屏视频展示产品**：难以体现跨岗位并发状态流转与原位人机把关机制，且视频在亮／暗色切换、移动端适配及交互探索上远不如可控确定性组件清晰。

## Consequences

- 业务方、投资人与医院访客打开门户根目录 `/` 即可在无后端部署条件下试玩 Agent 任务、观察多岗位协作与结构化临床数据、理解系统模型与评测闭环；研发与临床产品成员可通过顶部导航或页脚入口直达 `/docs/` 及原有全部交互探索页（`/workflows/`、`/ontology/`、`/architecture/`、`/ui/`、`/agent/`）。
- 本地 `.prototypes/landing-page/` 的等轴测影片原型已被本版设计取代，不再作为 Landing Page 的核对基准。
- Landing Page 的数据 Fixture、UI 交互与暗色／移动端布局纳入自动化回归体系：构建期执行确定性 Fixture Schema 校验与 `pnpm docs:check`（含构建产物防泄露扫描），测试期由门户组件单测与静态端到端回归套件共同验证零控制台错误、零外部请求、亮／暗主题一致与零横向溢出。
- 关联前期门户架构决策：[三上下文词汇表、解耦业务本体套件与交互式文档门户](2026-11-29-interactive-docs-ontology-portal.md)。
