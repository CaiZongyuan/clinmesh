<p align="center"><img src="apps/web/src/assets/clinmesh-mark.webp" width="144" alt="ClinMesh 标志"></p>

# ClinMesh

ClinMesh 是面向 Agent 评测、产品验证和医疗信息系统研究的中国公立医院仿真 HIS。系统以 FHIR R5 作为标准互操作接口，以显式业务命令承载挂号、医嘱、药房、收费、医保、库存和病案等医院流程，并内置基于 `pi-durable` 与 `@ui-sdk/react` 的临床助手、独立患者代理与实时语音交互能力。

项目只处理虚构、合成或不可逆脱敏的演示数据，不用于真实诊疗、真实医保结算或真实患者信息存储。

## 当前工程形态

ClinMesh 使用 pnpm workspace 和 Turborepo 组织 6 包 TypeScript monorepo：

```text
Browser (apps/web · React 19.2 + @ui-sdk/react + @clinmesh/ui)
   |
   +-- Web static assets & 多空间工作台（临床 / 全屏聊天 / 智能体 / 科研 / 设置）
   +-- /api/his/v1/* · /api/sim/v1/* · /api/agents/* · /api/voice/*
   +-- /fhir/R5/*
            |
            v
    apps/server (Hono on Node.js · 共享 Command + pi-durable + 百炼语音代理)
            |
            v
    operational SQLite（WAL；HIS 领域表 + 独立连接挂载 pi_* 持久会话表）
    + Reference SQLite（全局只读疾病/药品/检验目录）+ Guidelines SQLite
```

当前工程交付可持久运行的单实例 Web + Server 发布与 `clinmesh` Agent CLI：同一个 Hono 服务提供 Web 静态资源、SPA fallback、健康检查、会话认证、岗位业务 API、临床助手与患者代理运行时（`pi-durable`）、阿里云百炼实时语音（Paraformer STT + Sambert TTS）代理与 FHIR R5 只读接口。挂号员、分诊护士、门诊医生、收费员和药师通过共享 Command 推进普通门诊 Encounter；登记员、住院医生与病区护士完成住院建档入科、医嘱执行、检查送检、手术、转科及出院结算清床，病案人员审核并归档医生提交的病案首页，能力边界见[住院与手术流程](docs/architecture/inpatient-workflows.md)。

内置临床助手以 `pi-durable` 持久引擎结合 `@ui-sdk/react` 协同桥接运行，支持前端动态 BYOK、本机 CLI 服务商发现与显式 Mock 模式；只读查询、界面导航与草稿预填自主执行，所有 `hisOperationCatalog` 中声明为 `risk: 'high-risk-write'` 的正式临床、药事、手术与财务写入一律经 Park+Signal 挂起等待医生显式确认，详见[Agent 操作与反馈](docs/agent-capabilities.md)。

FHIR 公开面固定为 R5 `5.0.0`，当前只声明并实现资源 read、vread、instance history 和白名单 Search。业务写入只走 `/api/his/v1` 与 `/api/sim/v1` 的受控 Command；服务器不宣告通用 FHIR create/update/delete、自定义 FHIR Operation、项目 Profile 或 Implementation Guide 一致性。

## 仓库结构

```text
apps/
  web/              Vite + React 19.2 多空间工作台、@ui-sdk/react 桥接与实时语音条
  server/           Node.js Hono 后端、FHIR/HTTP adapter、pi-durable 运行时与 Web 静态资源入口
  cli/              Agent 原生 HIS CLI、human profile 与 Agent task runtime
packages/
  contracts/        Zod schema、DTO、hisOperationCatalog 与 FHIR 辅助类型
  core/             无平台依赖的领域纯函数和客户端规则
  ui/               基于 @ui-sdk/react 的视觉 primitives、主题引擎与设计 token
imaging-assets/     影像素材清单、匹配规则与报告整理规则（不含像素）
pathology-assets/   病理切片素材清单与报告整理规则（不含像素）
docs/               架构、测试、Agent 工程规范、Agent Notes 和研究记录
scripts/            依赖边界、UI 一致性、文档校验与 CI 分流脚本
skills/             项目启动后供运行时 Agent 使用的 ClinMesh CLI skills
docs/decisions/     共享 Agent Notes（架构、流程与测试决策）
```

6 个 workspace 包遵循 `contracts -> core -> apps/*` 与 `ui -> apps/web` 的清晰单向依赖；`packages/ui` 不依赖 `packages/core` 或医院业务概念，业务视图统一由 `apps/web` 拥有。

## 快速开始

需要 Node.js `>=24.9.0` 与 pnpm `11.17.0`（由 `packageManager` 固定，可经 corepack 切换）。

```sh
pnpm install
cp .env.example .env
pnpm dev:server
```

`pnpm dev:server` 会自动构建 Web、迁移 SQLite、准备参考资料与指南库、seed 演示账号并监听 `http://127.0.0.1:51868/`；需要前端热更新开发入口时另开终端运行 `pnpm dev:web`（`http://127.0.0.1:51888/`）。

打开 `http://127.0.0.1:51868/`，以 `doctor@demo.clinmesh.local` 和 `.env` 中的 `CLINMESH_DEMO_PASSWORD`（从 `.env.example` 复制时默认为 `ClinMesh-demo-password-2026!`）登录。全部合成岗位账号、模型与语音配置见 [部署指南](docs/deployment.md)。

默认环境首次启动需要联网，自动同步疾病、药品与检验目录，并取得固定版本的五目录 r3 和 OpenDRG 2026-10-20 完整 DRG 资料；无需人工复制目录或另跑导入。后续启动复用已核验资料，缺失或损坏时重新获取，失败保留既有资料并停止准备。默认安装只准备并核验 DRG 资料，不启用住院分组；按[运行时 DRG 规则启用](docs/deployment.md#运行时-drg-规则启用)物化规则包、提供部署审核并配置环境变量后，住院可进行 CHS-DRG 3.0 预分组与费用推演，归档时冻结分组，医保办以合成支付参数模拟核定。该能力仅用于仿真，不代表地方正式医保分组或结算。

`pnpm dev:lan` 同样自动准备参考与 DRG 资料。Docker 在镜像构建时取得完整参考资料，容器可离线启动。独立 Node.js 生产部署与其他配置步骤见 [部署指南](docs/deployment.md)。

## Agent CLI

`clinmesh` 从同一 `hisOperationCatalog` 生成全部 canonical HIS 命令和只读 FHIR R5 命令。先离线发现 operation，再读取单项 schema；这两个命令不需要 Server 或凭据：

```sh
pnpm clinmesh operations list
pnpm clinmesh operations schema encounter.diagnosis.draft.set
```

Human mode 使用 Better Auth profile，密码只从 stdin 读取。下面的环境变量只存在于当前 shell，不进入 argv 或 profile：

```sh
printf '%s\n' "$CLINMESH_DEMO_PASSWORD" | pnpm clinmesh auth login \
  --profile doctor \
  --server-url http://127.0.0.1:51868 \
  --email doctor@demo.clinmesh.local \
  --password-stdin
pnpm clinmesh context show --profile doctor
pnpm clinmesh doctor queue list --profile doctor
```

Agent runner 为每个任务注入 `CLINMESH_SERVER_URL`、`CLINMESH_TOKEN` 和 `CLINMESH_AGENT_TASK_ID`。Agent mode 只使用这个短期 Capability Grant，不读取 human profile；一个 token 只承担一个 Practitioner Role 和显式 operation allowlist。所有 write 都要求 `--idempotency-key`，修改既有事实还从 operation schema 取得 expected version 字段。write 返回 `ambiguous_outcome` 时，使用原 operation ID 和原 key 查询 receipt，不直接重发：

```sh
pnpm clinmesh context show
pnpm clinmesh command receipt get \
  --operation-id encounter.diagnosis.draft.set \
  --idempotency-key <original-key>
```

成功默认输出 JSON；human mode 可显式使用 `--output table`。复杂诊断、处方、检验结果和结构化病历通过 `--input @<workspace-file>` 或 `--input -` 提交。CLI 不提供任意 URL、method/body、SQL、FHIR write、Bundle 或通用 operation invoke。

运行时 Agent Skills 位于 [`skills/`](skills)，供项目启动后操作 HIS 的 Agent 使用，按 administrator、registration、triage、doctor、inpatient、billing、pharmacy 和 FHIR 分域；`clinmesh-shared` 统一说明 context、schema、高危确认红线、幂等和错误恢复。命令路径与 Skill 示例由同一测试约束。

## 质量检查

主检查集合覆盖全部 6 个 workspace 包、边界检查、类型、lint、UI 一致性、测试、短性能门禁、文档校验与生产构建：

```sh
pnpm check
```

常用的窄检查：

```sh
pnpm verify:boundaries
pnpm typecheck
pnpm lint
pnpm lint:ui-consistency
pnpm test
pnpm doc-sync
pnpm --filter @clinmesh/server test
pnpm --filter @clinmesh/web test
```

`pnpm check` 同时构建 Web、CLI 与 Server，并验证 Node.js Server 生产 bundle 可以读取 Web 静态资源。

## 文档与决策

- [项目介绍与架构概览](docs/overview.md)：新同事入门，先读这一篇。
- [文档入口](docs/index.md)：按运行使用、当前合同、工程协作和研究导航。
- [部署指南](docs/deployment.md)、[Agent 操作与反馈](docs/agent-capabilities.md)、[影像检查](docs/imaging.md)与[病理切片会诊](docs/pathology.md)：真实运行与岗位操作。
- [系统架构](docs/architecture.md)（含[门诊](docs/architecture/outpatient-workflows.md)、[住院与手术](docs/architecture/inpatient-workflows.md)、[处方医嘱与药事](docs/architecture/orders-and-pharmacy.md)、[检验检查与报告](docs/architecture/examinations-and-reports.md)、[收费结算与医保](docs/architecture/billing-and-insurance.md)与[临床决策支持与质控](docs/architecture/clinical-decision-support.md)）、[前端架构](docs/frontend-architecture.md)、[临床 UI 合同](docs/ui/design.md)与[领域词汇](CONTEXT.md)：当前边界与统一语言。
- [Agent 工程开发](docs/agent-development.md)、[测试策略](docs/testing.md)与[文档规则](docs/AGENTS.md)：协作与验证。
- [Issue 规格规则](docs/agents/issue-tracker.md)、[Agent Notes](docs/decisions/README.md)、[工程记忆](docs/memory/memory.md)与[研究索引](docs/research/README.md)：需求规格、决策、操作经验和外部证据。

仓库 Markdown 是唯一可编辑文档来源，通过 `pnpm doc-sync`（`verify:docs` + `verify:agent-notes`）校验相对链接、锚点与 Agent Note 格式。影响架构、协议、持久化、工程流程或测试策略的非平凡决策使用 `docs/decisions/` 记录，格式见 [Agent Notes](docs/decisions/README.md)。

## 数据与安全约束

- 只提交合成医疗数据和公开、授权的最小术语子集。唯一的例外是 [影像素材清单](imaging-assets/README.md) 与 [病理切片素材清单](pathology-assets/README.md) 登记的公开授权、已去标识的影像：仓库只提交清单，像素与来源文件留在本地素材目录，不进入 Git、日志、模型输入或业务数据库。
- 禁止提交真实患者身份、诊疗、医保、支付和第三方平台凭证。
- Agent tools 采用窄 schema、受信 context binding、确定性幂等键、预期版本、统一高危确认分级和完整审计。
- 不向 Agent 提供任意 SQL、URL、FHIR Bundle 或任意 method/path/body 写工具。
- `references/` 是本地只读研究输入，已被 Git 忽略，不参与构建和文档校验。
