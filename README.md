<p align="center"><img src="apps/web/src/assets/clinmesh-mark.webp" width="144" alt="ClinMesh 标志"></p>

# ClinMesh

ClinMesh 是面向 Agent 评测、产品验证和医疗信息系统研究的中国公立医院仿真 HIS。系统以 FHIR R5 作为只读标准互操作接口，以显式业务命令承载挂号、分诊、诊疗、医技检查、处方医嘱、药房、收费、医保、住院、手术、DRG 与病案等医院流程，并在 Web 工作台内直接集成 `pi-durable` 临床助手、实时语音交互与 `@ui-sdk/react` 原位协作能力。

项目只处理虚构、合成或不可逆脱敏的演示数据，不用于真实诊疗、真实医保结算或真实患者信息存储。

## 当前工程形态

ClinMesh 使用 pnpm workspace 和 Turborepo 组织 TypeScript monorepo：

```text
Browser (apps/web: React 19 + @ui-sdk/react + Tailwind CSS 4)
   |
   +-- Web static assets & multi-space AppRail (/chat · /agents · /research · /settings)
   +-- /api/his/v1/* · /api/sim/v1/* · /api/auth/*
   +-- /api/agents/*  (pi-durable SSE + Park/Signal UI bridge & approvals)
   +-- /api/voice/*   (Bailian Paraformer realtime STT WS + Sambert TTS)
   +-- /fhir/R5/*     (FHIR R5 5.0.0 read-only interoperability)
            |
            v
    apps/server (Hono on Node.js + single-writer SQLite)
            ^
            |
    apps/cli (clinmesh CLI + Agent Capability Grant)
```

当前工程具备可持久运行的单实例 Web + Server 发布与独立 Agent CLI：同一个 Hono 服务提供 Web 静态资源、SPA fallback、健康检查、会话认证、十岗位业务 API、内置 `pi-durable` 双智能体会话与审批桥接、阿里云百炼语音接口以及 FHIR R5 只读接口。挂号员、分诊护士、门诊医生、收费员和药师通过共享 Command 推进普通门诊 Encounter；登记员、住院医生、病区护士、病案人员与医保办完成住院建档入科、医嘱执行、按采血管合管送检、手术与同台造影转 PCI、转科、出院结算清床、病案首页归档及 CHS-DRG 3.0 核定，能力边界见[住院与手术流程](docs/architecture/inpatient-workflows.md)。SQLite 保存 FHIR current/history、业务事实、审计、Action Trace、outbox、模型用量账本与智能体持久化会话状态。

内置 `Clinician Assistant` 运行在服务端 `pi-durable` 持久化运行时中，采用「黑名单 + 高危确认红线，其余默认放行」策略（`GET /api/agents/capabilities`），经 `hisOperationCatalog` 延迟发现、QuickJS `codemode`、临床工作流宏及 `@ui-sdk/react` 浏览器桥接协同起草与导航；所有高风险正式临床与财务提交均自动挂起，等待登录人类医生一键审阅确认后再以登录人类身份执行共享 Command。门诊问诊与助手输入框支持内置阿里云百炼 Paraformer 实时语音转写与 Sambert 患者语音合成（未配置密钥时自动降级浏览器 Web Speech API）。

FHIR 公开面固定为 R5 `5.0.0`，当前只声明并实现资源 read、vread、instance history 和白名单 Search。业务写入只走 `/api/his/v1` 与 `/api/sim/v1` 的受控 Command；服务器不宣告通用 FHIR create/update/delete、自定义 FHIR Operation、项目 Profile 或 Implementation Guide 一致性。

## 仓库结构

```text
apps/
  web/            Vite + React 19 多空间医院工作台（@ui-sdk/react + 外观主题引擎 + 临床助手 + 语音交互）
  server/         Node.js Hono 后端、FHIR/HTTP adapter、pi-durable 运行时、语音代理与 config/drg/ 配置
  cli/            Agent 原生 HIS CLI、human profile、Agent task runtime 与 skills/ 运行时 Skills
  docs/           Rspress 交互式文档门户配置、公开白名单（public-manifest.ts）与 scripts/ 投影校验脚本
packages/
  contracts/      Zod schema、DTO、HIS Operation Catalog、Agent 能力清单、语音与 FHIR 辅助类型
  core/           无平台依赖的领域纯函数、临床评分、组套预筛与客户端规则
  ui/             基于 @ui-sdk/react 与 Tailwind CSS 4 的交互原语、主题引擎与语义 token
  ontology/       自包含业务本体解析、跨模型校验与图谱查询包
docs/             8 份顶层全大写核心文档，以及 guides/、architecture/、engineering/、ontology/、glossaries/、decisions/、memory/、research/ 等二级目录
imaging-assets/   影像素材清单、匹配规则与报告整理规则（不含像素）
pathology-assets/ 病理切片素材清单与报告整理规则（不含像素）
scripts/          ci/、dev/、verify/ 分类的 CI 编排、本地开发与边界／UI／文档／本体校验脚本
```

包之间的依赖方向是 `contracts -> core` 与 `ontology`，`ui` 保持独立（不依赖 `core`、`ontology` 或医院业务概念），详细前端架构见[前端架构](docs/architecture/frontend-architecture.md)。

## 快速开始

需要 Node.js `>=24.9.0` 与 pnpm `11.17.0`（由 `packageManager` 固定，可经 corepack 切换）。

```sh
pnpm install
cp .env.example .env
pnpm dev:server
```

`pnpm dev:server` 会自动构建 Web、迁移 SQLite、准备参考目录与指南资料、seed 演示账号并监听 `http://127.0.0.1:51868/`；需要前端热更新时另开终端运行 `pnpm dev:web`（`http://127.0.0.1:51888/`），局域网体验运行 `pnpm dev:lan`。

打开 `http://127.0.0.1:51868/`，以 `doctor@demo.clinmesh.local` 和 `.env` 中的 `CLINMESH_DEMO_PASSWORD`（从 `.env.example` 复制时默认为 `ClinMesh-demo-password-2026!`）登录。全部十个合成岗位账号与环境配置见 [部署指南](docs/guides/deployment.md)。

默认环境首次启动需要联网，自动同步疾病、药品与检验目录，并取得固定版本的五目录 r3 和 OpenDRG 2026-10-20 完整 DRG 资料及 58 份锁定临床指南快照；无需人工复制目录或另跑导入。固定 PCI 病例与五例心肾专病 `Authored Case Pack` 无需配置外部模型即可离线跑通完整门诊与住院流程。默认安装只准备并核验 DRG 资料，不启用住院分组；按[运行时 DRG 规则启用](docs/guides/deployment.md#运行时-drg-规则启用)配置后，住院可进行 CHS-DRG 3.0 预分组、归档冻结与医保办模拟核定。该能力仅用于仿真，不代表地方正式医保分组或结算。

独立 Node.js 生产直跑、局域网访问、AI 模型与语音密钥配置步骤见 [部署指南](docs/guides/deployment.md)。

## Agent CLI

`clinmesh` 从同一 Operation Catalog 生成全部 canonical HIS 命令和只读 FHIR R5 命令。先离线发现 operation，再读取单项 schema；这两个命令不需要 Server 或凭据：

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

九个运行时 Agent Skills 位于 [`apps/cli/skills/`](apps/cli/skills)，供项目启动后操作 HIS 的 Agent 使用，按 administrator、registration、triage、doctor、billing、pharmacy、inpatient 和 FHIR 分域；`clinmesh-shared` 统一说明 context、schema、幂等和错误恢复。命令路径与 Skill 示例由同一测试约束。

## 质量检查

主检查集合覆盖边界检查、类型检查、lint、UI 一致性检查、单元／浏览器／E2E 测试、短性能门禁、文档校验与生产构建：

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
pnpm verify:ontology
pnpm docs:check
pnpm --filter @clinmesh/server test
pnpm --filter @clinmesh/web test
```

## 文档与决策

- [产品定位与架构概览](docs/PRODUCT.md)：新同事入门，先读这一篇。
- [医院业务全景](docs/BUSINESS.md)、[数据架构与素材边界](docs/DATA.md)、[演进路线图](docs/ROADMAP.md)与[词汇表索引](GLOSSARY-MAP.md)：三上下文领域语言、门诊本体切片与规划方向。
- [部署指南](docs/guides/deployment.md)、[临床助手能力与协作指南](docs/guides/agent-capabilities.md)、[PCI 黄金病例演示](docs/guides/pci-demo.md)、[影像检查](docs/guides/imaging.md)与[病理切片会诊](docs/guides/pathology.md)：真实运行与岗位操作。
- [系统架构](docs/ARCHITECTURE.md)（含[门诊](docs/architecture/outpatient-workflows.md)、[住院与手术](docs/architecture/inpatient-workflows.md)、[处方医嘱与药事](docs/architecture/orders-and-pharmacy.md)、[检验检查与报告](docs/architecture/examinations-and-reports.md)、[收费结算与医保](docs/architecture/billing-and-insurance.md)与[临床决策支持与质控](docs/architecture/clinical-decision-support.md)）、[前端架构](docs/architecture/frontend-architecture.md)与[临床 UI 设计合同](docs/DESIGN.md)：当前边界与交互规范。
- [Agent 工程开发](docs/engineering/agent-development.md)、[测试策略](docs/TESTING.md)与[文档治理规则](docs/AGENTS.md)：协作、目录铁律与验证。
- [Issue 规格规则](docs/engineering/agents/issue-tracker.md)、[Agent Notes](docs/decisions/README.md)、[工程记忆](docs/memory/memory.md)与[研究索引](docs/research/README.md)：需求规格、决策、操作经验和外部证据。

仓库 Markdown 与 `docs/ontology/` 是唯一可编辑文档与本体来源。`apps/docs/public-manifest.ts` 是公开页面与本体切片白名单（`Public Manifest`），Rspress 门户从中构建静态交互式文档站点（落地页 `/` 与 `docs/PRODUCT.md` 承担门户导航），并由 `.github/workflows/docs.yml` 发布到 GitHub Pages。

影响架构、协议、持久化、工程流程或测试策略的非平凡决策使用 `docs/decisions/` 记录，格式见 [Agent Notes](docs/decisions/README.md)。

## 数据与安全约束

- 只提交合成医疗数据和公开、授权的最小术语子集。唯一的例外是 [影像素材清单](imaging-assets/README.md) 与 [病理切片素材清单](pathology-assets/README.md) 登记的公开授权、已去标识的影像：仓库只提交清单，像素与来源文件留在本地素材目录，不进入 Git、日志、模型输入或业务数据库。
- 禁止提交真实患者身份、诊疗、医保、支付和第三方平台凭证。
- Agent tools 采用窄 schema、受信 context binding、幂等键、预期版本、风险分级和审计。
- 不向 Agent 提供任意 SQL、URL、FHIR Bundle 或任意 method/path/body 写工具。
- `references/` 是本地只读研究输入，已被 Git 忽略，不参与构建和文档发布。
