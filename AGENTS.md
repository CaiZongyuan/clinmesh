# AGENTS.md

ClinMesh 是面向 Agent 的中国公立医院仿真 HIS。修改业务或接口前阅读 [系统架构](docs/ARCHITECTURE.md)、[医院业务全景](docs/BUSINESS.md) 与 [词汇表索引](GLOSSARY-MAP.md)；开发、交付、录屏或 GitHub 写入前阅读 [工程记忆](docs/memory/memory.md)；协作与授权见 [Agent 工程开发](docs/engineering/agent-development.md)，文档归属与维护规程见 [docs/AGENTS.md](docs/AGENTS.md)，包级约束见目标路径下的子目录 `AGENTS.md`（`packages/`、`apps/server/`、`apps/web/`、`apps/docs/`）。

## 核心文档与目录铁律

`docs/` 顶层**仅允许以下 8 份固定全大写核心文档**，由 `scripts/verify/verify-docs.ts` 自动门禁守卫；严禁在 `docs/` 顶层新增第 9 份散落 `.md`，也严禁向仓库根目录新增杂项目录：

| 文档 | 定位 |
| --- | --- |
| [`docs/AGENTS.md`](docs/AGENTS.md) | 文档治理宪章、目录铁律与维护操作手册（改什么 → 改哪份 → 跑什么） |
| [`docs/PRODUCT.md`](docs/PRODUCT.md) | 产品定位、当前能力边界与新成员总览 |
| [`docs/BUSINESS.md`](docs/BUSINESS.md) | 医院业务域全景与业务本体入口 |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 系统架构任务路由（指向 `docs/architecture/` 细粒度合同） |
| [`docs/DESIGN.md`](docs/DESIGN.md) | 临床 UI 设计合同与语义 Token 规范 |
| [`docs/DATA.md`](docs/DATA.md) | 数据来源、参考／指南库、素材与隐私边界总路由 |
| [`docs/TESTING.md`](docs/TESTING.md) | 测试策略、可观察证据与验证门禁合同 |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | 仓内唯一允许登记 `planned` 方向的演进路线图 |

其余文档与配置按固定二级目录归位：操作手册入 `docs/guides/`，架构与前端／DRG 详细合同入 `docs/architecture/`，工程规范与模板入 `docs/engineering/`，业务本体入 `docs/ontology/`，四上下文词表入 `docs/glossaries/`，决策记录入 `docs/decisions/`，工程记忆入 `docs/memory/`，内部资料入 `docs/research/`、`docs/postmortem/`、`docs/benchmarks/`；仓内受控数据清单、素材清单与锁文件统一归 `data/`（`data/{manifests,hospital-packs,imaging,pathology,recipes,view-definitions}/`），运行时 CLI Skills 位于 `apps/cli/skills/`，DRG 运行配置位于 `apps/server/config/drg/`，PR 模板位于 `.github/PULL_REQUEST_TEMPLATE.md`，工程脚本归类于 `scripts/{ci,dev,verify}/` 与 `apps/docs/scripts/`。

## Agent skills

主 Agent 默认统筹澄清、实施、验证与交付，需求确认并获授权后连续推进；分派、worktree 隔离、双轴审查与交付边界见 [开发入口](docs/engineering/agent-development.md#开发入口) 与 [实施与交付](docs/engineering/agent-development.md#实施与交付)。

- 本机开发 skills 位于被忽略的 `.agents/skills/` 等宿主目录（不纳入 Git），保留上游原文及显式调用限制，通用 ADR 映射为 [Agent Note](docs/decisions/README.md)；产品运行时 `clinmesh-*` skills 位于 `apps/cli/skills/` 并随版本库同步。
- 专病包新增或修改（`apps/server/disease-packs/`）按 [专病包制作手册](docs/guides/disease-pack-authoring.md) 逐步执行。
- 代码简化保留行为与合同，可用时调用 `reduce-complexity`；编写 skills 或 `AGENTS.md` 时使用 `writing-for-agents`；普通文档遵循 [docs/AGENTS.md](docs/AGENTS.md)。

## Commands

```sh
pnpm install
pnpm dev:server
pnpm dev:server:fast
pnpm dev:web
pnpm dev:lan
pnpm init:reference-data
pnpm --filter @clinmesh/server start
pnpm verify:boundaries
pnpm typecheck
pnpm lint
pnpm lint:ui-consistency
pnpm test
pnpm doc-sync
pnpm check
```

生产构建直跑与离线参考数据初始化见[部署指南](docs/guides/deployment.md#生产构建与-nodejs-直跑)。只报告实际运行的检查。迭代时运行覆盖变更的最小检查；跨包接口、构建配置、文档投影或发布路径变化运行 `pnpm check`。纯文档、本体、设计资产或 PR 媒体变更只运行对应检查（如 `pnpm verify:docs`、`pnpm verify:agent-notes`、`pnpm verify:ontology`、`pnpm docs:check`），不重跑仍有效的证据。

## Standing orders

- 修改代码前先按 [Issue 规则](docs/engineering/agents/issue-tracker.md) 创建或关联 GitHub Issue 并明确范围；沿用已有 Issue 与授权。
- 提交、推送或提 PR 默认使用独立工作分支经 PR 合入 `main`，仅在用户明确要求时直接写入 `main`。Commit、Issue 和 PR 使用简体中文，PR 使用 [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md)，遵循 [消息与提交规范](docs/engineering/agent-development.md#消息与提交规范)。
- 用户要求记住的约束及可复用排障经验在任务结束前落盘：高频防错规则入对应范围 `AGENTS.md`，稳定协作偏好入 [工程记忆](docs/memory/memory.md)，低频排障入其场景子页，产品事实与决策理由归各自 owner。不记录密钥、真实凭证、患者信息、临时端口或已失效 PR 状态。
- 浏览器回归与真实入口验证默认使用 Playwright（见[测试策略](docs/TESTING.md#用户界面验证)），探索或会话接管按需选用 `agent-browser`。存在 `.prototypes/` 原型时，完工前必须对照原型 HTML 源码与真实浏览器渲染逐项核对，移除被替代旧面板并同步冲突的旧测试断言（细则见[浏览器与演示证据](docs/memory/browser-evidence.md#布局滚动与像素聚合)）。
- TypeScript 使用 ESM 和 strict mode。运行时边界、网络响应、工具 JSON 与持久化数据必须做 schema 校验；同进程已类型化的私有调用不重复校验。
- FHIR 固定为 R5 `5.0.0`，只声明实际实现的资源、SearchParameter 和 Operation；复杂业务状态变化统一走共享 Command 模块，HTTP、FHIR、前端与 Agent tools 不复制状态机。
- TanStack Query 拥有服务端状态，Zustand 只保存客户端视图状态，禁止同一接口结果双写。
- 前端与共享包遵循 [packages/AGENTS.md](packages/AGENTS.md) 与 [apps/web/AGENTS.md](apps/web/AGENTS.md) 的依赖方向、Tailwind CSS 4 语义 Token 与 `@ui-sdk/react` Agent-Ready 契约（高风险提交标 `data-agent-confirm`，侧栏与私密字段标 `data-agent-hidden` / `data-agent-secret`）。
- 临床助手与患者代理统一运行于 `pi-durable` 持久引擎（动态 BYOK / 本地 CLI / 显式 Mock 模式，实时语音经阿里云百炼代理与 Web Speech 降级）；Agent tools 使用窄 schema、受信 context binding、确定性幂等键、预期版本和完整审计，高危确认严格以 `hisOperationCatalog` 的 `risk: 'high-risk-write'` 为唯一真相源，禁止提供任意 URL、SQL、Bundle 或任意 method/path/body 写工具。Agent-facing CLI 的 `cliPath`、schema、错误或恢复合同变化时，同一 diff 同步 owning Operation Catalog、对应 `apps/cli/skills/clinmesh-*` Skill 与命令示例漂移测试。
- 数据合规严格遵守[两区数据合规红线](docs/DATA.md)：**Zone 1（Git 仓库与公开文档门户）**永久严禁提交真实患者病例、原始第三方数据集、不可再分发参考目录与 `Case Truth`，仓内 `data/` 仅存声明式 Manifest、契约、医院配置、摄取配方、[影像素材清单](data/imaging/README.md)、[病理切片素材清单](data/pathology/README.md)与小规模纯合成／CC0 夹具；**Zone 2（本机 `.data/` 与受控导入资产）**允许本机导入授权开源数据集与已完成去标识化的真实病例，入库前必须通过 `Asset Manifest` 的强制 `Data Classification` 与 `De-identification Attestation` 校验；未脱敏原始 PHI 与真实生产医院／医保／支付凭证全境永久禁止。放射影像与病理切片像素及源文件不入 Git、日志、模型输入或 SQLite，展示保留署名；Agent 不读取含影像或切片的像素及截图，仅用文字快照与聚合量（无影像界面与原型图可正常读取）。患者预问诊上传的合成／授权报告或药盒图片仅在管理员显式配置专用 `vision` 识别服务且通过 `ByokSsrfGuard` 与 `external-llm` 部署策略时，经元数据剥离重编码后瞬时发往该专用视觉识别服务提取结构化摘录，原图与像素严禁进入对话模型、临床助手上下文、SQLite、日志或 Git；`Case Truth` 保持硬隔离。
- 开发与验收默认使用合成 Provider、受控模型流和临时数据库。压测或真实模型运行须获用户针对当次运行的明确许可；失败后停止并保留诊断，不自行重试、改参或扩载。
- 非平凡架构、流程、协议或测试策略变更必须新增或更新 [Agent Note](docs/decisions/README.md)。文档只写当前状态且单一事实单一 owner（仅 [演进路线图](docs/ROADMAP.md) 允许登记 `planned` 方向）；不修改只读的本地 `references/`；文件以单个 LF 换行结束，禁止提交生成目录、构建产物或密钥。
