<div align="center">

<img src="apps/web/src/assets/clinmesh-mark.webp" width="96" alt="ClinMesh 标志" />

# ClinMesh

**面向医疗智能体评测、人机原位协同与医疗信息系统研究的医院仿真 HIS**

10 岗位真实医院交接 · FHIR R5 `5.0.0` 只读互操作 · `pi-durable` 原位临床助手 · 单岗位 Agent CLI · 11 模型业务本体

<p>
  <a href="https://caizongyuan.github.io/clinmesh/"><img src="https://img.shields.io/badge/Portal-Interactive_Docs-0052D9?style=flat" alt="交互式产品与文档门户" /></a>
  <a href="https://github.com/CaiZongyuan/clinmesh/actions/workflows/ci.yml"><img src="https://github.com/CaiZongyuan/clinmesh/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/CaiZongyuan/clinmesh/actions/workflows/docs.yml"><img src="https://github.com/CaiZongyuan/clinmesh/actions/workflows/docs.yml/badge.svg" alt="Documentation" /></a>
  <img src="https://img.shields.io/badge/FHIR-R5_5.0.0-0969DA?style=flat" alt="FHIR R5 5.0.0" />
  <img src="https://img.shields.io/badge/Node-%3E%3D24.9.0-339933?style=flat&logo=node.js&logoColor=white" alt="Node >=24.9.0" />
  <img src="https://img.shields.io/badge/pnpm-11.17.0-F69220?style=flat&logo=pnpm&logoColor=white" alt="pnpm 11.17.0" />
</p>

[在线产品与文档门户 ↗](https://caizongyuan.github.io/clinmesh/) · [核心能力](#核心能力) · [快速开始](#快速开始) · [核心配置](#核心配置) · [系统架构](#系统架构) · [仓库结构](#仓库结构) · [人机协同与 Agent CLI](#人机协同与-agent-cli) · [文档导航](#业务本体与文档导航) · [数据与安全](#数据与安全红线)

</div>

> [!IMPORTANT]
> ClinMesh 是面向 Agent 评测、产品验证与医疗信息系统研究的**合成医院仿真系统**。项目仅处理虚构、合成或受控去标识的演示数据，**不用于真实临床诊疗、真实医保结算或真实患者信息存储**；完整数据隔离边界与公开去标识影像／病理素材例外见 [数据架构与素材边界](docs/DATA.md)。

## 核心能力

ClinMesh 以医院真实岗位交接为核心，在单一共享业务内核上同时服务人类医护岗位、工作台内置临床助手与外部任务 Agent。所有交互最终汇入同一套受控 Command、状态机与审计链，确保每次运行均可隔离、可复现、可追溯。

| 维度 | 当前已交付能力 | 详细说明 |
| --- | --- | --- |
| **10 岗位全院闭环仿真** | 挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办、管理员，叠加受控 LIS／放射／病理系统执行者，按 `Workspace` 与 `Epoch` 隔离重放 | [医院业务全景](docs/BUSINESS.md) |
| **人机双轨协作面** | Web 工作台内置 `pi-durable` + `@ui-sdk/react` 原位临床助手（黑名单默认放行、高危正式提交一键挂起审批）；外部任务 Agent 经单岗位 `Capability Grant` 调用 `clinmesh` CLI | [临床助手指南](docs/guides/agent-capabilities.md) |
| **FHIR R5 + 显式 Command** | FHIR 固定为 R5 `5.0.0` 只读互操作面（read、vread、instance history、白名单 Search）；全部临床与财务写入走带幂等键、`expectedVersion` 与完整审计的显式 Command | [FHIR 与 Command 合同](docs/architecture/fhir-and-commands.md) |
| **多空间临床工作台与语音** | 5 空间 `AppRail`（临床工作台、全屏聊天、个人智能体、临床科研、设置中心）、6 套 WCAG AA 主题引擎（支持零 JS `.zip` 主题包），以及阿里云百炼实时语音问诊与合成 | [临床 UI 设计合同](docs/DESIGN.md) |
| **11 模型业务本体与交互门户** | 解耦的 `ontology-plus` 11 模型业务本体切片（`docs/ontology/outpatient/`）、三上下文领域词表（`GLOSSARY-MAP.md`）与静态投影 Rspress 交互式门户 | [在线交互门户 ↗](https://caizongyuan.github.io/clinmesh/) |

### 临床业务闭环覆盖

| 业务线 | 核心岗位 | 已落地流程与机制 | 合同 Owner |
| --- | --- | --- | --- |
| **仿真病例与专病包** | 管理员 | 一键准备固定 PCI 黄金病例与五例心肾专病 `Authored Case Pack`、编辑激活 `Patient Persona`、新 `Epoch` 重置重放与隐藏 `Case Truth` 硬隔离 | [仿真、病例与素材](docs/architecture/simulation.md) · [PCI 演示](docs/guides/pci-demo.md) |
| **普通门诊闭环** | 挂号员、分诊护士、门诊医生、收费员、药师 | 单一 `Encounter` 贯穿挂号、分诊体征、文字／语音问诊、12 字段结构化病历电子签名、主次诊断、检验检查、本院／外延处方分轨、七项完诊门禁、收费与发药结案 | [门诊业务流程](docs/architecture/outpatient-workflows.md) · [处方与药事](docs/architecture/orders-and-pharmacy.md) |
| **检验检查与多模态阅片** | 医生、病区护士、系统执行者 | 四类医技共享内核、门诊预付费放行、住院按采血管合管送检、连续报告已阅窗口；覆盖心电／心超功能检查、胸片与胸部 CT 平扫阅片及乳腺切片病理会诊 | [检验、检查与报告](docs/architecture/examinations-and-reports.md) · [影像](docs/guides/imaging.md) · [病理](docs/guides/pathology.md) |
| **住院与同台 PCI 手术** | 登记员、病区护士、住院医生、病案人员 | 住院证转收与直接入院、分床与三方转科、长期／临时／PRN 医嘱校对与给药、手术六要素与知情同意、同台造影转 PCI、台内基数用药与耗材净差额核实、出区清床与病案首页归档 | [住院与手术流程](docs/architecture/inpatient-workflows.md) |
| **收费结算与合成医保** | 收费员 | 费用预览、成功／拒绝／结果未知三种支付模拟、多费用合并收款与逐分配原路退款、住院预交金与首次冻结结算、品规级甲乙丙医保待遇与结算后关联更正 | [收费、结算与医保](docs/architecture/billing-and-insurance.md) |
| **临床决策、质控与 DRG** | 医生、病案人员、医保办 | 六项确定性临床风险算子、心血管及术后医嘱组套预筛、58 份锁定临床指南专题、四关口双层事中质控与受审计 `Clinical Override`；按配置启用 CHS-DRG 3.0 预分组、归档冻结与模拟核定 | [临床决策支持与质控](docs/architecture/clinical-decision-support.md) · [CHS-DRG 启用](docs/guides/deployment.md#运行时-drg-规则启用) |

## 快速开始

### 1. 环境准备与安装

- **Node.js `>=24.9.0` 与 pnpm `11.17.0`**：仓库 [`.npmrc`](.npmrc) 开启了 `engine-strict=true`，Node 版本低于 `24.9.0` 时 `pnpm install` 会直接报错退出；系统默认若为旧版 Node，可用 `pnpm runtime set node 24 -g`（或 `nvm` / `fnm`）切换后再执行安装。
- **原生模块与首次联网下载**：数据库驱动 `better-sqlite3` 在缺少预编译产物时需本机 C++ 编译工具链（Linux `python3`/`make`/`g++` 或 macOS Xcode CLT）。配置完整参考库后首次启动会同步约 300–400 MB 离线资料（ICD-10、医保药品、`laboratory-cn`、五目录 r3 / OpenDRG 离线包与 58 份锁定临床指南），耗时约数分钟；经代理访问公网时在命令前附加 `NODE_USE_ENV_PROXY=1`。

```sh
git clone https://github.com/CaiZongyuan/clinmesh.git
cd clinmesh
pnpm install
pnpm dev
```

缺少必填配置时，回环或私有局域网监听上的非生产 `sandbox` 启动会复用工作区 `.data/development.env` 中由当前用户独占读写的配置。生产构建和 `live` 需显式配置。首次断网启动可登录演示账号，诊断和检验依赖完整参考目录。详见[部署指南](docs/guides/deployment.md#2-配置开发或部署环境)。

### 2. 按场景选择启动方式

| 使用场景 | 启动命令 | 访问地址 | 说明与依赖关系 |
| --- | --- | --- | --- |
| **一键体验 / 后端开发** | `pnpm dev`（或 `pnpm dev:server`） | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建前端、执行 `db:prepare`（迁移并准备参考、DRG 与指南资料），随后以 `tsx watch` 启动 Hono 服务并 seed 演示账号；单终端启动，前端无热更新 |
| **后端日常快速热重启** | `pnpm dev:server:fast` | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建前端、仅执行数据库迁移检查（`db:prepare --migrations-only`）并以 `tsx watch` 启动后端，跳过离线目录与指南重复核验；适合离线资料已就绪后的日常开发重启 |
| **前端开发（热更新联调）** | 终端 1 `pnpm dev:server`（或 `pnpm dev:server:fast`）<br>终端 2 `pnpm dev:web` | `http://127.0.0.1:51888/` | `dev:web` 运行 Vite HMR 并将 `/api`、`/fhir` 代理至 `51868`，**不能脱离后端服务独立启动** |
| **局域网体验（一体化）** | `pnpm dev:lan` | `http://<局域网IP>:51888/` | 单终端同时拉起后端与 Vite（`0.0.0.0:51888`）并注入 `CLINMESH_TRUSTED_ORIGINS`，多网卡/WSL 可设 `CLINMESH_LAN_IP`；**勿与 `dev:server` 同时运行** |
| **局域网后端入口（无 watch）** | `pnpm --filter @clinmesh/server dev:prepared` | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建前端、执行同一套数据库和资料准备，再无 watch 启动后端，供 `dev:lan` 复用 |
| **生产构建直跑** | `pnpm build`<br>`pnpm --filter @clinmesh/server db:migrate`<br>`pnpm init:reference-data`（按需）<br>`pnpm --filter @clinmesh/server start` | `http://127.0.0.1:51868/` | `start` 仅启动 `node dist/index.js`（只校验 schema、不自动迁移也不同步离线资料，断网可直跑）；首次或更新离线 DRG 参考与指南时先显式运行 `pnpm init:reference-data` |
| **本地文档门户预览** | `pnpm docs:dev` | 终端打印地址 | 本地预览 Rspress 交互式产品与文档门户（线上版见 [caizongyuan.github.io/clinmesh](https://caizongyuan.github.io/clinmesh/)） |

> [!NOTE]
> **为什么同时运行 `pnpm dev:server` 和 `pnpm dev:web` 会看到两个前端界面？**`pnpm dev:server` 在 `51868` 端口既提供后端 API，也直接托管已构建好的 Web 静态页；`pnpm dev:web` 在 `51888` 端口提供带热更新的 Vite 前端并把 API 代理到 `51868`。**仅体验或调试后端时，只启动 `pnpm dev:server` 访问 `http://127.0.0.1:51868/` 即可；开发前端页面时再另开 `pnpm dev:web`，并统一访问 `http://127.0.0.1:51888/`**。

### 3. 启动验证与首次体验

1. **检查服务健康状态**：确认返回 `{"service":"clinmesh-server","status":"ok","fhirVersion":"5.0.0"}`（`/fhir/R5/metadata` 需登录后访问）：

```sh
curl http://127.0.0.1:51868/api/health
```

2. **首次登录准备患者数据（必做）**：全新数据库初始化后**没有待诊患者**，直接用医生登录会看到空诊室。合成岗位共用 `CLINMESH_DEMO_PASSWORD`。零配置自举生成的随机口令可从终端提示的 `.data/development.env` 读取，显式配置的默认口令由 `.env.example` 提供，值为 `ClinMesh-demo-password-2026!`。配置细节见[部署指南](docs/guides/deployment.md#2-配置开发或部署环境)。
   - 先用管理员 `admin@demo.clinmesh.local` 登录，进入「模拟数据」一键准备 **固定 PCI 黄金病例** 或五例心肾专病 `Authored Case Pack`（无需外部 AI 模型即可走通完整门诊与住院闭环，完整演练见 [PCI 黄金病例演示](docs/guides/pci-demo.md)）。
   - 再切换岗位账号（如 `registrar`、`triage`、`doctor`、`cashier`、`pharmacist`、`inpatient-doctor`、`ward-nurse`、`medical-records`、`medical-insurance`，后缀均为 `@demo.clinmesh.local`，完整清单见 [部署指南](docs/guides/deployment.md#5-启动并验证)）体验院内交接。
3. **配置 AI 助手与语音（可选）**：首次进入时默认未接入外部模型，打开界面「设置 → 模型与服务商」即可直接切换 `mock` 模式体验，或配置浏览器端 BYOK（OpenAI 兼容 / Anthropic / Gemini，密钥仅保存在浏览器本地并通过请求头转发，不写入服务端数据库）；也可按下方说明在 `.env` 开启服务端默认模型、本地 CLI 模型或阿里云百炼语音。

## 核心配置

需要自定义开发配置时可从 `.env.example` 创建 `.env`。高频开关速查如下，完整参数说明（含 13 项语音限流、DRG 审核配置、模型用量上限与 SQLite 运维）由唯一 owner [部署指南](docs/guides/deployment.md) 维护：

| 分组 | 关键变量 / 配置方式 | 摘要与生效条件 |
| --- | --- | --- |
| **基础必填与端口** | `CLINMESH_AUTH_SECRET`、`CLINMESH_CURSOR_SECRET`、`CLINMESH_DEMO_PASSWORD`、`CLINMESH_DATABASE_PATH`、`CLINMESH_HOST` / `CLINMESH_PORT` | 两个 Secret ≥32 字符、密码 ≥12 字符、数据库禁止 `:memory:`，默认 `127.0.0.1:51868`（见 [配置开发或部署环境](docs/guides/deployment.md#2-配置开发或部署环境)） |
| **AI 模型（前端 BYOK）** | Web 界面「设置 → 模型与服务商」 | 客户端 BYOK 仅在 `sandbox` 支持指定公网 HTTPS 端点。本地 Ollama 或内网网关须在服务端配置为默认模型或登记为院内端点。见[服务端端点登记](docs/guides/deployment.md#服务端端点登记) |
| **本地/内网模型白名单** | `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` | 用于服务端选定的模型端点与院内只读探测。见[服务端端点登记](docs/guides/deployment.md#服务端端点登记) |
| **本机 CLI 模型发现** | `CLINMESH_LOCAL_CLI_PROVIDERS=true` | 默认 `false`；开启重启后开放本机 `pi` / `claude` / `codex` CLI 模型源 |
| **服务端默认 AI（可选）** | `CLINMESH_AI_BASE_URL`、`CLINMESH_AI_API_KEY`、`CLINMESH_AI_BRIEF_MODEL`、`CLINMESH_AI_INVESTIGATION_MODEL`（及可选 `CLINMESH_AI_CONSULTATION_MODEL`） | 启用服务端默认模型时**前四项必须同时配置**（见 [AI 模型配置](docs/guides/deployment.md#4-配置-ai-模型与语音交互可选)） |
| **百炼语音（可选）** | `BAILIAN_TOKEN`（兼容 `DASHSCOPE_API_KEY`）、`BAILIAN_TTS_VOICE` | 未配置自动降级浏览器 Web Speech API |
| **指南全文检索** | `CLINMESH_GUIDELINE_DEPLOYMENT_POLICY=internal-testing` | 默认 `default` 下 58 份指南可检索数为 `0`，本地测试须显式设为 `internal-testing` 并重启（见 [免费指南全文同步](docs/guides/deployment.md#免费指南全文同步)） |
| **CHS-DRG 3.0 分组** | `CLINMESH_DRG_RULES_DIRECTORY` 与 `CLINMESH_DRG_RULES_REVIEW_PATH` | 默认仅离线核验；在 `.env` 同时取消两项注释并重启即可启用（见 [运行时 DRG 规则启用](docs/guides/deployment.md#运行时-drg-规则启用)） |

<details>
<summary>展开查看可选素材同步命令与常见启动排障</summary>

**按需同步参考库与影像／病理素材**（未安装素材时系统照常启动，放射／病理仅显示“本院当前未开展”）：

```sh
pnpm init:reference-data            # 基于构建产物显式执行 DRG 离线参考同步与 58 份临床指南准备
pnpm reference:sync -- --check      # 只读核对 ICD-10 / 药品 / 检验参考库
pnpm guidelines:prepare -- --check  # 核对 58 份临床指南库
pnpm imaging:sync                   # 拉取公开去标识胸片 / 胸部 CT DICOM（代理加 NODE_USE_ENV_PROXY=1）
pnpm pathology:sync                 # 拉取公开去标识乳腺病理切片（约 1.2 GB）
```

**常见启动排障**：

- **`pnpm install` 报 Node 版本不兼容**：`.npmrc` 强制校验 `node >= 24.9.0`，请先切换至 Node 24（如 `pnpm runtime set node 24 -g` 并确保其 `bin` 目录在 `PATH` 前部）再安装。
- **首次 `pnpm dev:server` 卡在下载或报网络超时**：首次需下载约 300–400 MB 参考与指南数据；使用代理时请运行 `NODE_USE_ENV_PROXY=1 pnpm dev:server`。
- **接入本地 Ollama / LM Studio 报 `LLM_SSRF_BLOCKED`**：在 `.env` 设置服务端默认模型并登记院内推理端点，重启后使用服务端配置。见[服务端端点登记](docs/guides/deployment.md#服务端端点登记)。
- **端口 `51868` 或 `51888` 被占用**：勿同时运行 `pnpm dev:server` 与 `pnpm dev:lan`（`dev:lan` 已自带后端与前端）；仅独立运行 `dev:server` 或生产 `start` 时可通过 `.env` 中的 `CLINMESH_PORT` 更换后端端口（`dev:web` / `dev:lan` 的 Vite 代理固定指向 `127.0.0.1:51868` 且前端端口固定为 `51888`）。
- **生产 `pnpm --filter @clinmesh/server start` 启动即报错退出**：生产入口仅启动 `node dist/index.js`，只校验 schema 而不隐式迁移或同步离线资料，须先执行 `pnpm --filter @clinmesh/server db:migrate`（需要初始化离线 DRG 参考与临床指南时另行执行 `pnpm init:reference-data`）。

</details>

## 系统架构

ClinMesh 是运行在单个 Node.js 进程中的 TypeScript 模块化单体：同一个 Hono 服务托管 Web 静态资源、SPA fallback、会话认证、十岗位业务 API、内置 `pi-durable` 智能体 SSE 与审批桥接、阿里云百炼语音代理以及 FHIR R5 只读接口，所有可变业务状态持久化于单写者 file-backed SQLite。

```mermaid
flowchart TB
    subgraph clients["多入口与协作层"]
        web["Web 多空间工作台 (apps/web)"]
        assistant["Clinician Assistant (pi-durable)"]
        voice["百炼实时语音 (STT / TTS)"]
        cli["clinmesh Agent CLI (apps/cli)"]
    end

    subgraph server["单进程模块化单体 · apps/server (Hono / Node.js)"]
        api["API 门面 (/api/his · /sim · /auth · /agents · /voice · /fhir/R5)"]
        identity["IdentityService · 受信 Actor Context 与岗位权限"]
        kernel["共享业务内核 · Query / Command · 临床质控 · CHS-DRG"]
        executor["CommandExecutor · 单事务 · 幂等键 · expectedVersion · 审计 · Outbox"]
    end

    subgraph storage["单写者持久化与异步模拟"]
        sqlite["Operational SQLite (FHIR + HIS 领域表 + 会话与用量账本)"]
        outbox["持久 Outbox Dispatcher (LIS / 放射 / 病理 / 支付模拟)"]
    end

    subgraph readonly["只读参考库与去标识素材边界"]
        ref["Reference SQLite (ICD-10 / 药品 / 检验 / DRG)"]
        guide["Guideline SQLite (58 份临床指南)"]
        media["本地去标识素材 (像素不入库)"]
    end

    web --> api
    assistant --> api
    voice --> api
    cli --> api
    api --> identity --> kernel --> executor
    executor --> sqlite
    executor --> outbox
    outbox -.-> kernel
    kernel -.-> ref
    kernel -.-> guide
    web -.-> media
```

- **多种入口，一个业务内核**：Web 工作台、内置临床助手与 `clinmesh` CLI 共用相同的 Query 与 Command Handler，HTTP 路由、智能体工具与 CLI 均不复制状态机。
- **标准读取与显式写入分层**：FHIR R5 `5.0.0` 仅承担标准资源 read、vread、instance history 与白名单 Search，不宣告通用 FHIR create/update/delete、自定义 Operation 或项目 Profile；全部业务写入只走受控 Command。
- **单一权威数据源**：`fhir-native` 资源以 FHIR JSON 为权威，`domain-native` 领域以关系表为权威并生成只读 FHIR 投影，`simulation-private` 仅仿真运行时可见，禁止双向修改。
- **原子提交与可恢复写意图**：短事务内原子落盘业务事实、审计、`Action Trace` 与 `outbox`；外部模拟在事务外执行，遇到 `ambiguous_outcome` 统一按原 `operationId + idempotencyKey` 查询回执恢复。
- **语义与实现解耦**：医院业务本体（`docs/ontology/`）独立于后端与前端框架，`Implementation Binding` 将本体语义映射到真实 `hisOperationCatalog` 与源码锚点。

## 仓库结构

ClinMesh 采用 pnpm workspace 与 Turborepo 组织 TypeScript monorepo：

| 路径 | 角色与职责 |
| --- | --- |
| `apps/web` | Vite + React 19 多空间医院工作台（`@ui-sdk/react`、6 套主题外观引擎、临床助手、百炼语音交互与多模态阅片） |
| `apps/server` | Node.js Hono 后端、FHIR/HTTP adapter、共享 Command 内核、`pi-durable` 运行时、语音代理与 `config/drg/` 配置 |
| `apps/cli` | Agent 原生 `clinmesh` CLI、human profile、Agent task runtime 与 `skills/` 下的 9 个运行时 Skills |
| `apps/docs` | Rspress 交互式产品落地页与文档门户、公开白名单（`public-manifest.ts`）及 `scripts/` 投影与泄露扫描脚本 |
| `packages/contracts` | Zod schema、DTO、`hisOperationCatalog`、Agent 能力清单、语音与 FHIR 辅助类型 |
| `packages/core` | 无平台依赖的领域纯函数、临床评分算子、专病组套预筛与客户端规则 |
| `packages/ui` | 基于 `@ui-sdk/react` 与 Tailwind CSS 4 的交互原语、外观主题引擎与语义 Token（不含医院业务概念） |
| `packages/ontology` | 自包含业务本体解析、跨模型引用校验与只读图谱查询包 |
| `docs/` | 顶层固定 8 份全大写核心文档，以及 `guides/`、`architecture/`、`engineering/`、`ontology/`、`glossaries/`、`decisions/`、`memory/`、`research/` |
| `data/` | 仓内受控数据治理目录：`manifests/`（参考目录、指南、DRG 锁文件与映射）、`imaging/` 与 `pathology/`（公开去标识素材清单，仅清单入库、不含像素） |
| `scripts/` | 归类为 `ci/`、`dev/`、`verify/` 的 CI 编排、本地开发与边界／UI／文档／本体门禁脚本 |

包依赖方向固定为 `contracts -> core` 与 `ontology`，`ui` 保持业务无关独立（不依赖 `core`、`ontology` 或医院领域概念），详见 [前端架构](docs/architecture/frontend-architecture.md)。

## 人机协同与 Agent CLI

### 内置 `Clinician Assistant`（原位协同与高危确认）

- **持久化与黑名单默认放行**：运行在服务端 `pi-durable` 持久化运行时中，采用「黑名单 + 高危确认红线，其余默认放行」策略（`GET /api/agents/capabilities`），硬禁 `auth.*`、`agent.*`、`data-agent-hidden` 与 `data-agent-secret`。
- **原位感知、起草与视觉反馈**：通过 `hisOperationCatalog` 延迟发现（`tool_search`）、临床工作流宏与 `@ui-sdk/react` UI 桥接协同读屏、导航与非破坏起草（可选只读代码执行默认关闭，管理员开启后仅编排只读查询 `mode: 'query'`），并配非阻塞 **Agent Presence** 动效与一键撤销（保留医生手改内容）。
- **高危正式提交一键把关**：病历签署、诊断确诊、处方／医嘱签发、完诊、出院与收退款等高风险写入一律经 `pi-durable` Park 挂起，等待登录人类医生审阅卡片并一键确认后，以登录人类身份执行共享 Command。
- **实时语音交互与透明可观测**：内置阿里云百炼 Paraformer 实时 STT 与 Sambert 患者 TTS（未配置密钥时自动降级浏览器 Web Speech API），并提供 **Context Inspector**、Side Chat、`@` 实体引用与本地 CLI 模型发现（`pi` / `claude` / `codex`），详见 [临床助手能力与协作指南](docs/guides/agent-capabilities.md)。

### `clinmesh` Agent CLI（单岗位受控执行）

`clinmesh` 从同一 `hisOperationCatalog` 生成全部 canonical HIS 命令和只读 FHIR R5 命令。离线发现与查看单项 schema 无需启动 Server 或凭据：

```sh
pnpm clinmesh operations list
pnpm clinmesh operations schema encounter.diagnosis.draft.set
```

<details>
<summary>展开查看 Human Mode 登录与 Agent Capability Grant / 回执恢复示例</summary>

Human mode 使用 Better Auth profile，密码仅从 stdin 读取，不进入 argv 或 profile：

```sh
printf '%s\n' "$CLINMESH_DEMO_PASSWORD" | pnpm clinmesh auth login \
  --profile doctor \
  --server-url http://127.0.0.1:51868 \
  --email doctor@demo.clinmesh.local \
  --password-stdin
pnpm clinmesh context show --profile doctor
pnpm clinmesh doctor queue list --profile doctor
```

Agent runner 为每个任务注入 `CLINMESH_SERVER_URL`、`CLINMESH_TOKEN` 与 `CLINMESH_AGENT_TASK_ID`。Agent mode 仅使用短期 `Capability Grant`（单一岗位、显式 operation allowlist），不读取 human profile；所有写操作必须携带 `--idempotency-key`，修改既有事实按 schema 提供预期版本字段。遇到 `ambiguous_outcome` 时凭原 operation ID 与原 key 查询回执，禁止换键重发：

```sh
pnpm clinmesh context show
pnpm clinmesh command receipt get \
  --operation-id encounter.diagnosis.draft.set \
  --idempotency-key <original-key>
```

成功默认输出 JSON（human mode 支持 `--output table`），复杂载荷经 `--input @<workspace-file>` 或 `--input -` 提交。CLI 不提供任意 URL、method/body、SQL、FHIR write、Bundle 或通用 operation invoke。

</details>

九个运行时 Agent Skills 位于 [`apps/cli/skills/`](apps/cli/skills)，覆盖 `administrator`、`registration`、`triage`、`doctor`、`billing`、`pharmacy`、`inpatient` 与 `fhir`，由 `clinmesh-shared` 统一约束 context、schema、幂等与恢复语义，命令路径与示例由自动化漂移测试守卫。

## 质量检查

全量主门禁覆盖包边界校验、类型检查、lint、UI 一致性检查、单元／浏览器／E2E 测试、短性能门禁、文档与本体校验及生产构建：

```sh
pnpm check
```

<details>
<summary>展开查看常用窄检查命令</summary>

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

</details>

## 业务本体与文档导航

仓库 Markdown 与 [`docs/ontology/outpatient/`](docs/ontology/outpatient) 是唯一可编辑事实源；[`apps/docs/public-manifest.ts`](apps/docs/public-manifest.ts) 定义公开白名单（`Public Manifest`），由 Rspress 构建为 [在线交互式产品与文档门户 ↗](https://caizongyuan.github.io/clinmesh/)（覆盖互动产品落地页 `/`、研发蓝图 `/docs/`、门诊泳道演练 `/workflows/`、11 模型本体浏览器 `/ontology/`、架构探索 `/architecture/`、真实 UI 画廊 `/ui/` 与 Agent 操作面 `/agent/`），经 `.github/workflows/docs.yml` 自动部署至 GitHub Pages。

| 阅读目标 | 核心入口 |
| --- | --- |
| **新成员总览** | [产品定位与架构概览](docs/PRODUCT.md) · [医院业务全景](docs/BUSINESS.md) · [领域词表上下文地图](GLOSSARY-MAP.md) |
| **部署与实操演练** | [部署指南](docs/guides/deployment.md) · [院内接入评估清单与只读探测](docs/guides/integration-assessment.md) · [PCI 黄金病例演示](docs/guides/pci-demo.md) · [临床助手能力与协作指南](docs/guides/agent-capabilities.md) · [影像检查](docs/guides/imaging.md) · [病理切片会诊](docs/guides/pathology.md) |
| **系统与前端合同** | [系统架构导航](docs/ARCHITECTURE.md) · [FHIR 与 Command 合同](docs/architecture/fhir-and-commands.md) · [Agent 接入与能力边界](docs/architecture/agent-integration.md) · [前端架构](docs/architecture/frontend-architecture.md) · [临床 UI 设计合同](docs/DESIGN.md) |
| **临床业务子域** | [门诊](docs/architecture/outpatient-workflows.md) · [住院与手术](docs/architecture/inpatient-workflows.md) · [处方与药事](docs/architecture/orders-and-pharmacy.md) · [检验检查](docs/architecture/examinations-and-reports.md) · [收费与医保](docs/architecture/billing-and-insurance.md) · [临床决策与质控](docs/architecture/clinical-decision-support.md) |
| **数据、测试与路线图** | [数据架构与素材边界](docs/DATA.md) · [测试策略](docs/TESTING.md) · [演进路线图（Planned）](docs/ROADMAP.md) |
| **工程协作与决策** | [Agent 工程开发](docs/engineering/agent-development.md) · [文档治理规则](docs/AGENTS.md) · [Issue 规格规则](docs/engineering/agents/issue-tracker.md) · [Agent Notes](docs/decisions/README.md) · [工程记忆](docs/memory/memory.md) · [研究索引](docs/research/README.md) |

## 数据与安全红线

- **两区数据合规与去标识边界**：**Zone 1（Git 仓库与公开文档门户）**永久严禁提交真实患者病例、原始第三方数据集、不可再分发参考目录与 `Case Truth`，仓库 `data/` 仅存声明式 Manifest、医院配置、[影像素材清单](data/imaging/README.md)与[病理切片素材清单](data/pathology/README.md)及小规模纯合成／CC0 夹具；**Zone 2（本机 `.data/`）**仅允许在通过 `Asset Manifest` 的 `Data Classification` 与 `De-identification Attestation` 校验后导入授权开源数据集或已完成去标识化的病例，像素与源文件永不进入 Git、日志、模型输入或业务数据库（详规见[数据架构与素材边界](docs/DATA.md)）。
- **零真实患者信息与生产凭证**：严禁提交真实患者身份、诊疗记录、医保／支付凭证或第三方密钥。
- **最小权限与显式审计**：Agent 工具统一采用窄 schema、受信 context binding、幂等键、预期版本、临床风险分级与完整审计，绝不提供任意 SQL、URL、FHIR Bundle 或任意 method/path/body 写工具。
- **只读研究输入隔离**：本地 `references/` 目录已被 Git 忽略，仅用于工程研究参考，不参与构建、运行时读取或公开文档门户发布。
