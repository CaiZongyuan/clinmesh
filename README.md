<div align="center">

<img src="apps/web/src/assets/clinmesh-mark.webp" width="96" alt="ClinMesh 标志" />

# ClinMesh

**面向医疗智能体评测、人机原位协同与医疗信息系统研究的医院仿真 HIS**

11 岗位真实医院交接 · 两轴装配 · 诊前预问诊与独立患者端 · FHIR R5 `5.0.0` 只读互操作 · `pi-durable` 临床助手（只提案） · 11 模型业务本体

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
> ClinMesh 是面向 Agent 评测、产品验证与医疗信息系统研究的**合成医院仿真系统**。项目仅处理虚构、合成或受控去标识的演示数据，**不用于真实临床诊疗、真实医保结算或真实患者信息存储**；`live` 模式仅支持 `specialist-lite` 用于部署演练与院内接入联调，**不接真实患者**；完整数据隔离边界与公开去标识影像／病理素材例外见 [数据架构与素材边界](docs/DATA.md)。

## 核心能力

ClinMesh 以医院真实岗位交接为核心，在单一共享业务内核上同时服务人类医护岗位、患者端入口、工作台内置临床助手与外部任务 Agent。所有交互最终汇入同一套受控 Command、状态机与审计链，确保每次运行均可隔离、可复现、可追溯。

| 维度 | 当前已交付能力 | 详细说明 |
| --- | --- | --- |
| **11 岗位全院闭环仿真** | 挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办、随访护士、管理员，叠加受控 LIS／放射／病理等系统执行者，按 `Workspace` 与 `Epoch` 隔离重放（默认演示配置 `m1-outpatient` 下关闭随访护士与住院岗位） | [医院业务全景](docs/BUSINESS.md) |
| **一套代码两轴装配** | 按 `capabilityScope`（`full-hospital` / `specialist-lite`）× `worldMode`（`sandbox` / `live`）与 6 套预设装配（`live × full-hospital` 拒绝启动），提供 11 个院内集成窄端口与 8 项部署策略；`live` 仅支持 `specialist-lite` 用于部署演练与院内接入联调，不接真实患者 | [系统范围与拓扑](docs/architecture/system.md) · [部署指南](docs/guides/deployment.md) |
| **人机双轨协作面** | Web 工作台内置 `pi-durable` + `@ui-sdk/react` 原位临床助手（受委托会话约束，仅投影查询、只读预检与 `propose`；临床建议经 `clinical-changeset.propose` 进入草稿层，医生在中栏原位采纳与签批；不产生临床事实的第 ② 档操作按管理员设置审批，页面责任控件强制人工操作）；外部任务 Agent 经单岗位 `Capability Grant` 调用 `clinmesh` CLI | [Agent 接入与能力边界](docs/architecture/agent-integration.md) · [临床助手指南](docs/guides/agent-capabilities.md) |
| **诊前预问诊与独立患者端** | 独立 `previsit` 模块以“预问诊任务”产出冻结交接包并按版本引用就诊事实；独立 React 19 患者端 `apps/patient-h5`（`/p/`）提供预问诊、结果查看、随访三个应用（后两个在默认演示配置 `m1-outpatient` 下关闭），并与工作台共用 `@clinmesh/openui` 生成式界面组件 | [门诊业务流程](docs/architecture/outpatient-workflows.md#诊前补充病史) · [患者检查结果页](docs/architecture/frontend-architecture.md#患者检查结果页) |
| **FHIR R5 + 显式 Command** | 可选 `fhir-interop` 插件提供按装配切片裁剪的 FHIR R5 `5.0.0` 只读互操作面（read、vread、instance history、白名单 Search）；非生效提案走 `propose`，全部临床与财务写入走带幂等键、`expectedVersion` 与完整审计的显式 Command | [FHIR 与 Command 合同](docs/architecture/fhir-and-commands.md) |
| **多空间临床工作台与语音** | 5 空间 `AppRail`（临床工作台、全屏聊天、个人智能体、随 `lakehouse` 插件显隐的临床科研、设置中心）、6 套 WCAG AA 主题引擎（支持零 JS `.zip` 主题包），以及可选 `voice` 插件（百炼云语音或院内 FunASR/CosyVoice，按部署策略受控回退 Web Speech） | [临床 UI 设计合同](docs/DESIGN.md) |
| **11 模型业务本体与交互门户** | 解耦的 `ontology-plus` 11 模型业务本体切片（`docs/ontology/outpatient/`）、四上下文领域词表（`GLOSSARY-MAP.md`）与静态投影 Rspress 交互式门户 | [在线交互门户 ↗](https://caizongyuan.github.io/clinmesh/) |

### 临床业务闭环覆盖

| 业务线 | 核心岗位 | 已落地流程与机制 | 合同 Owner |
| --- | --- | --- | --- |
| **仿真病例与黄金案例** | 门诊医生、管理员 | 全院沙盒工作台提供“选择黄金案例”入口（两例冠心病评估：外院 CTA 显著狭窄／未见明显狭窄），同人同例可继续或重新开始，启动时“今天”为真实今天、等待检查时自动快进；管理员另可准备固定 PCI 病例与五例心肾专病 `Authored Case Pack`（需切至 `full-hospital` 演示配置），编辑激活 `Patient Persona`，按新 `Epoch` 重置重放并硬隔离 `Case Truth` | [仿真、病例与素材](docs/architecture/simulation.md) · [PCI 演示](docs/guides/pci-demo.md) |
| **诊前预问诊与患者端** | 患者、门诊医生 | 挂号同事务创建预问诊任务，患者经 `/p/previsit` 补充病史与随身外院资料，提交或接诊时冻结交接包（按版本引用 `visitFacts`）；结果查看（`/p/results`）与随访（`/p/followup`）在默认 `m1-outpatient` 演示配置下关闭 | [门诊业务流程](docs/architecture/outpatient-workflows.md#诊前补充病史) · [患者通道认证](docs/architecture/security-and-reliability.md#患者通道认证) |
| **普通门诊闭环** | 挂号员、分诊护士、门诊医生、收费员、药师 | 单一 `Encounter` 贯穿挂号、分诊体征、预问诊交接、诊中文字／语音问诊与后台事实整理、诊疗建议（通用层与专病层两层）、12 字段结构化病历电子签名与修订、主次诊断（区分初步／已确认／已排除）、检验检查、本院／外延处方分轨、七项完诊门禁（完诊时一并复核报告）、收费与发药结案 | [门诊业务流程](docs/architecture/outpatient-workflows.md) · [处方与药事](docs/architecture/orders-and-pharmacy.md) |
| **检验检查与多模态阅片** | 医生、病区护士、系统执行者 | 四类医技共享内核、门诊预付费放行、住院按采血管合管送检、报告三态（待查看、已查看待复核、已复核）与唯一阅读器；覆盖心电／心超功能检查、胸片与胸部 CT 平扫阅片及乳腺切片病理会诊（病理会诊在默认 `m1-outpatient` 演示配置下关闭） | [检验、检查与报告](docs/architecture/examinations-and-reports.md) · [影像](docs/guides/imaging.md) · [病理](docs/guides/pathology.md) |
| **纵向闭环** | 门诊医生、随访护士、患者 | 检查结果闭环（含孤儿认领、异常随访、外送追踪与逐版放行）、照护计划首次签批、随访工作项与患者端结果／随访页；默认演示配置 `m1-outpatient` 下关闭照护计划、随访工作项与运营台、随访护士岗、患者随访与结果页及长期入组，切至 `full-hospital` 演示配置后开放（见[部署指南](docs/guides/deployment.md#2-配置开发或部署环境)） | [检验、检查与报告](docs/architecture/examinations-and-reports.md#闭环报告逐版复核) · [临床决策支持与质控](docs/architecture/clinical-decision-support.md) |
| **住院与同台 PCI 手术** | 登记员、病区护士、住院医生、病案人员 | 住院证转收与直接入院、分床与三方转科、长期／临时／PRN 医嘱校对与给药、手术六要素与知情同意、同台造影转 PCI、台内基数用药与耗材净差额核实、出区清床与病案首页归档（默认 `m1-outpatient` 演示配置下关闭住院岗位，体验前须切至 `full-hospital`） | [住院与手术流程](docs/architecture/inpatient-workflows.md) |
| **收费结算与合成医保** | 收费员 | 费用预览、成功／拒绝／结果未知三种支付模拟、多费用合并收款与逐分配原路退款、住院预交金与首次冻结结算、品规级甲乙丙医保待遇与结算后关联更正 | [收费、结算与医保](docs/architecture/billing-and-insurance.md) |
| **临床决策、专病包 v2 与 DRG** | 医生、病案人员、医保办 | 六项确定性临床风险算子、后台按就诊事实版本生成的门诊两层诊疗建议（`outpatient_advice_run` / `outpatient_advice_revision` 归 `cds`）、专病包 v2（`apps/server/disease-packs/` 下 `coronary-cad`、`familial-hypercholesterolemia`、`t2dm-renal-care`，统一 `formatVersion: 2` 制品目录与离线考卷门禁）、58 份锁定临床指南专题、四关口双层事中质控与受审计 `Clinical Override`；按配置启用可选 `drg-cn` 插件执行 CHS-DRG 3.0 预分组、归档冻结与模拟核定 | [临床决策支持与质控](docs/architecture/clinical-decision-support.md) · [专病包制作手册](docs/guides/disease-pack-authoring.md) · [CHS-DRG 启用](docs/guides/deployment.md#运行时-drg-规则启用) |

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

缺少必填配置时，回环或私有局域网监听上的非生产 `sandbox` 启动会复用工作区 `.data/development.env` 中由当前用户独占读写的配置；生产构建和 `live`（仅限 `specialist-lite` 部署演练与联调，不接真实患者）需显式配置。首次断网启动可登录演示账号，诊断和检验依赖完整参考目录。详见[部署指南](docs/guides/deployment.md#2-配置开发或部署环境)。

### 2. 按场景选择启动方式

| 使用场景 | 启动命令 | 访问地址 | 说明与依赖关系 |
| --- | --- | --- | --- |
| **一键体验 / 后端开发** | `pnpm dev`（或 `pnpm dev:server`） | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建前端、执行 `db:prepare`（迁移并准备参考、DRG 与指南资料），随后以 `tsx watch` 启动 Hono 服务并 seed 演示账号；默认启用 `m1-outpatient` 演示配置，单终端启动，前端无热更新 |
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

2. **首次登录准备患者数据（必做）**：全新数据库初始化后**没有待诊患者**，直接进入诊室会看到空队列。合成岗位共用 `CLINMESH_DEMO_PASSWORD`。零配置自举生成的随机口令可从终端提示的 `.data/development.env` 读取，显式配置的默认口令由 `.env.example` 提供，值为 `ClinMesh-demo-password-2026!`。配置细节见[部署指南](docs/guides/deployment.md#2-配置开发或部署环境)。
   - **默认路径（`m1-outpatient` 演示配置）**：本地源码开发启动默认启用 `m1-outpatient`，已关闭住院、随访护士、照护计划、随访工作项、患者结果与随访页、长期入组及病理会诊。使用门诊医生 `doctor@demo.clinmesh.local` 登录，在工作台点击 **“选择黄金案例”**，从两例冠心病评估（外院 CTA 显著狭窄／未见明显狭窄）择一发起（同人同例可继续或重新开始，启动时“今天”为真实今天、等待检查时自动快进），可选择亲自体验 `/p/previsit` 预问诊或由 AI 自动完成；需人工处理挂号、分诊或收费时切换至对应门诊岗位账号。
   - **完整医院路径（PCI、住院、心肾专病病例包、病理会诊、随访等）**：先设置环境变量 `CLINMESH_DEMO_PROFILE=full-hospital` 或在 `.data/runtime-assembly.json` 将 `demoProfile` 设为 `"full-hospital"` 并重启服务（切换细则见[部署指南](docs/guides/deployment.md#2-配置开发或部署环境)）。随后用管理员 `admin@demo.clinmesh.local` 登录「模拟数据」准备固定 PCI 病例或五例心肾专病 `Authored Case Pack`（无需外部 AI 模型即可走通完整闭环，详见 [PCI 黄金病例演示](docs/guides/pci-demo.md)），再切换 `inpatient-doctor`、`ward-nurse`、`medical-records`、`medical-insurance`、`followup` 等岗位账号（完整清单见[部署指南](docs/guides/deployment.md#5-启动并验证)）。
3. **配置 AI 助手与语音（可选）**：首次进入时默认未接入外部模型，打开界面「设置 → 模型与服务商」即可直接切换 `mock` 模式体验，或配置 `openai-compatible` / `anthropic` / `gemini` 个人 API Key（经服务端 AES-256-GCM 加密写入独立凭据文件 `.data/server-credentials.enc.json`，浏览器零密钥持久化）；也可按下方说明在 `.env` 开启服务端默认模型、本地 CLI 模型或语音提供方。

## 核心配置

需要自定义开发配置时可从 `.env.example` 创建 `.env`。高频开关速查如下，完整参数说明（含 13 项语音限流、院内语音配置、DRG 审核配置、8 项部署策略、模型用量上限与 SQLite 运维）由唯一 owner [部署指南](docs/guides/deployment.md) 维护：

| 分组 | 关键变量 / 配置方式 | 摘要与生效条件 |
| --- | --- | --- |
| **基础必填与端口** | `CLINMESH_AUTH_SECRET`、`CLINMESH_CURSOR_SECRET`、`CLINMESH_DEMO_PASSWORD`、`CLINMESH_DATABASE_PATH`、`CLINMESH_HOST` / `CLINMESH_PORT` | 两个 Secret ≥32 字符、密码 ≥12 字符、数据库禁止 `:memory:`，默认 `127.0.0.1:51868`（见[配置开发或部署环境](docs/guides/deployment.md#2-配置开发或部署环境)） |
| **演示配置切换** | `CLINMESH_DEMO_PROFILE` 或 `runtime-assembly.json` 的 `demoProfile` | 仅适用于 `sandbox × full-hospital`；`m1-outpatient`（源码开发默认）关闭 7 项非首期门诊能力，`full-hospital` 开放全院完整能力，环境变量优先级高于文件（见[配置开发或部署环境](docs/guides/deployment.md#2-配置开发或部署环境)） |
| **AI 模型与加密凭据** | Web 界面「设置 → 模型与服务商」及 `CLINMESH_CREDENTIAL_MASTER_KEY` | 个人模型与语音 API Key 加密存于服务端 `.data/server-credentials.enc.json`（浏览器零密钥存储）；客户端推理端点仅在允许自带密钥的 `sandbox` 支持公网 HTTPS 端点，本地 Ollama 或内网网关须在服务端配置为默认模型或登记为院内端点（见[服务端端点登记](docs/guides/deployment.md#服务端端点登记)） |
| **本地/内网模型白名单** | `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` | 用于服务端选定的模型端点与院内只读探测（见[服务端端点登记](docs/guides/deployment.md#服务端端点登记)） |
| **本机 CLI 模型发现** | `CLINMESH_LOCAL_CLI_PROVIDERS=true` | 默认 `false`，同时受 `deploymentPolicy.localCliCredentials` 控制；开启重启后开放本机 `pi` / `claude` / `codex` CLI 模型源 |
| **服务端默认 AI（可选）** | `CLINMESH_AI_BASE_URL`、`CLINMESH_AI_API_KEY`、`CLINMESH_AI_BRIEF_MODEL`、`CLINMESH_AI_INVESTIGATION_MODEL`（及可选 `CLINMESH_AI_CONSULTATION_MODEL`） | 启用服务端默认模型时**前四项必须同时配置**（见[AI 模型配置](docs/guides/deployment.md#4-配置-ai-模型与语音交互可选)） |
| **语音（云端或院内）** | `BAILIAN_TOKEN`（兼容 `DASHSCOPE_API_KEY`）、`BAILIAN_TTS_VOICE`；或 `CLINMESH_VOICE_STT_PROVIDER` / `CLINMESH_VOICE_TTS_PROVIDER` | 未配置云端或院内提供方时仅在插件启用且部署策略允许下回退浏览器 Web Speech API（见[院内语音配置](docs/guides/deployment.md#院内语音funasr-2pass-与-cosyvoice)） |
| **指南全文检索** | `CLINMESH_GUIDELINE_DEPLOYMENT_POLICY=internal-testing` | 默认 `default` 下 58 份指南可检索数为 `0`，本地测试须显式设为 `internal-testing` 并重启（见[免费指南全文同步](docs/guides/deployment.md#免费指南全文同步)） |
| **CHS-DRG 3.0 分组** | `CLINMESH_DRG_RULES_DIRECTORY` 与 `CLINMESH_DRG_RULES_REVIEW_PATH` | 默认仅离线核验；在 `.env` 同时取消两项注释并重启即可启用（见[运行时 DRG 规则启用](docs/guides/deployment.md#运行时-drg-规则启用)） |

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
- **接入本地 Ollama / LM Studio 报 `LLM_SSRF_BLOCKED`**：在 `.env` 设置服务端默认模型并登记院内推理端点，重启后使用服务端配置（见[服务端端点登记](docs/guides/deployment.md#服务端端点登记)）。
- **端口 `51868` 或 `51888` 被占用**：勿同时运行 `pnpm dev:server` 与 `pnpm dev:lan`（`dev:lan` 已自带后端与前端）；仅独立运行 `dev:server` 或生产 `start` 时可通过 `.env` 中的 `CLINMESH_PORT` 更换后端端口（`dev:web` / `dev:lan` 的 Vite 代理固定指向 `127.0.0.1:51868` 且前端端口固定为 `51888`）。
- **生产 `pnpm --filter @clinmesh/server start` 启动即报错退出**：生产入口仅启动 `node dist/index.js`，只校验 schema 而不隐式迁移或同步离线资料，须先执行 `pnpm --filter @clinmesh/server db:migrate`（需要初始化离线 DRG 参考与临床指南时另行执行 `pnpm init:reference-data`）。

</details>

## 系统架构

ClinMesh 是“一套代码、两轴装配（`capabilityScope × worldMode`）”的单进程 TypeScript 模块化单体：支持 `full-hospital`、`specialist-lite`、`p-01`、`p-02`、`p-03`、`previsit-only` 6 套预设（`live × full-hospital` 拒绝启动，`live` 仅限 `specialist-lite` 部署演练与联调，不接真实患者），并由 `ModuleHost` 装配 L1–L4 共 23 个规范模块（3 `core` + 12 `domain` + 8 个可独立删除的 `optional` 插件）、11 个院内集成窄端口与 8 项部署策略。同一个 Hono 服务托管 Web 静态资源、患者端 `/p/`、认证、业务 API、内置 `pi-durable` 智能体 SSE、可选语音代理以及按切片裁剪的 FHIR R5 只读接口，核心运行状态持久化于单写者 file-backed SQLite（`pi-durable` 会话在 `sandbox` 下同库存表，在 `live` 下拆分为独立 `.sessions.sqlite`）。

```mermaid
flowchart TB
    subgraph clients["多入口与协作层"]
        web["Web 多空间工作台 (apps/web)"]
        patient["独立患者端 (apps/patient-h5 · /p/)"]
        assistant["Clinician Assistant (pi-durable · 只提案)"]
        cli["clinmesh Agent CLI (apps/cli)"]
    end

    subgraph server["单进程模块化单体 · apps/server (Hono / Node.js)"]
        api["API 门面 (/api/his · /sim · /data · /assembly · /settings · /agents · /voice · /patient-channel · /fhir/R5)"]
        host["ModuleHost · 23 模块 (3 core / 12 domain / 8 optional 插件)"]
        kernel["薄 kernel · CommandExecutor / 11 窄端口 / 8 部署策略 / 审计 / Outbox"]
    end

    subgraph storage["持久化与异步模拟"]
        sqlite["Operational SQLite (FHIR + HIS 领域表 + 用量账本；会话在 sandbox 同库，live 拆分独立 .sessions.sqlite)"]
        catalog["Data Catalog SQLite (可选 DuckLake / BlobStore)"]
        outbox["持久 Outbox Dispatcher (LIS / 放射 / 病理 / 支付模拟)"]
    end

    subgraph readonly["只读参考库与去标识素材边界"]
        ref["Reference SQLite (ICD-10 / 药品 / 检验 / DRG)"]
        guide["Guideline SQLite (58 份临床指南)"]
        media["本地去标识素材 (像素不入库)"]
    end

    web --> api
    patient --> api
    assistant --> api
    cli --> api
    api --> host --> kernel
    kernel --> sqlite
    kernel --> catalog
    kernel --> outbox
    outbox -.-> kernel
    kernel -.-> ref
    kernel -.-> guide
    web -.-> media
```

- **两轴装配与插件隔离**：`worldMode × capabilityScope`、6 套预设与 `demoProfile` 由启动期统一校验；8 个可选插件（`drg-cn`、`remote-distribution`、`voice`、`fhir-interop`、`collaboration-canvas`、`imaging-viewer`、`lakehouse`、`agent-mirage`）支持按需加载与物理删除，详见[系统范围与拓扑](docs/architecture/system.md)。
- **多种入口，一个业务内核**：Web 工作台、患者端 H5、内置临床助手与 `clinmesh` CLI 共用相同的 Query 与 Command Handler，HTTP 路由、智能体工具与 CLI 均不复制状态机。
- **标准读取、提案与显式写入分层**：可选 `fhir-interop` 插件提供的 FHIR R5 `5.0.0` 仅承担按切片裁剪的标准资源只读互操作（read、vread、instance history 与白名单 Search）；非生效临床建议走 `propose`，全部业务写入只走受控 Command。
- **单一权威数据源与原子恢复**：`fhir-native` 资源以 FHIR JSON 为权威，`domain-native` 领域以关系表为权威并生成只读 FHIR 投影，`simulation-private` 仅仿真运行时可见；短事务内原子落盘业务事实、审计、`Action Trace` 与 `outbox`，遇到 `ambiguous_outcome` 统一按原 `operationId + idempotencyKey` 查询回执恢复。
- **语义与实现解耦**：医院业务本体（`docs/ontology/`）独立于后端与前端框架，`Implementation Binding` 将本体语义映射到真实 `hisOperationCatalog` 与源码锚点。

## 仓库结构

ClinMesh 采用 pnpm workspace 与 Turborepo 组织 TypeScript monorepo（5 个 `apps/*` + 7 个共享 `packages/*`）：

| 路径 | 角色与职责 |
| --- | --- |
| `apps/web` | Vite + React 19 多空间医院工作台：`src/shell/` + 13 个 `src/features/*` + 4 个懒加载可删 `src/plugins/*`（`@ui-sdk/react`、6 套主题引擎、临床助手、语音与设置中心） |
| `apps/patient-h5` | 独立 React 19 + `@clinmesh/ui` 患者端（挂载 `/p/`）：预问诊（`/p/previsit`）、结果查看（`/p/results`）、随访（`/p/followup`）三个应用（后两个在 `m1-outpatient` 下关闭）与沙盒 `/p/roleplay` |
| `apps/server` | Node.js Hono 模块化单体后端：薄 `src/kernel/`、L1–L4 共 23 个 `src/modules/*`（含 `previsit`、`clinical-proposal`、`longitudinal-care`、`clinical-evidence` 及 8 个可选插件）、`disease-packs/`（3 个 v2 专病包：`coronary-cad`、`familial-hypercholesterolemia`、`t2dm-renal-care`）、`config/drg/` 与 `drizzle/` |
| `apps/cli` | Agent 原生 `clinmesh` CLI（HIS / FHIR / `data`）、human profile、Agent task runtime 与 `skills/` 下的 10 个运行时 Skills |
| `apps/docs` | Rspress 交互式产品落地页与文档门户、公开白名单（`public-manifest.ts`）及 `scripts/` 投影与泄露扫描脚本 |
| `packages/contracts` | Zod schema、DTO、`hisOperationCatalog`、两轴装配／11 窄端口／8 部署策略契约、数据治理契约、Agent 能力清单、语音与 FHIR 类型 |
| `packages/core` | 无平台依赖的领域纯函数、临床评分算子、专病组套预筛与客户端规则 |
| `packages/ui` | 基于 `@ui-sdk/react` 与 Tailwind CSS 4 的交互原语、外观主题引擎与语义 Token（不含医院业务概念） |
| `packages/ontology` | 自包含业务本体解析、跨模型引用校验与只读图谱查询包 |
| `packages/openui` | 医患共用的声明式生成式界面包，按 `./validator`（纯运行时无 React）、`./clinical`（医生助手）与 `./patient`（患者端，零 `chart.js`）三子路径隔离 |
| `packages/data-foundation` | 独立数据底座：`Asset`/`Contract`/`Pack` Schema、Data Catalog SQLite、`BlobStorePort`、远端分发、SQL on FHIR v2 与可选 DuckLake |
| `packages/agent-mirage` | 可选 Mirage 只读 VFS 探索与虚拟 `clinmesh` CLI 适配包 |
| `data/` | 仓内受控数据治理目录：`manifests/`（含参考目录、指南、DRG 锁文件与 72 条冻结验收用例 `acceptance-cases.json`）、`hospital-packs/`、`imaging/`、`pathology/`、`recipes/`、`view-definitions/`（不含真实患者数据或像素） |
| `docs/` | 顶层固定 8 份全大写核心文档，以及 `guides/`、`architecture/`、`engineering/`、`ontology/`、`glossaries/`、`decisions/`、`memory/`、`research/`、`postmortem/`、`benchmarks/` |
| `scripts/` | 归类为 `ci/`、`dev/`、`verify/` 的 CI 编排、本地开发与边界／UI／文档／本体门禁脚本 |

包依赖方向由 `pnpm verify:boundaries` 强制守卫：`contracts -> core` / `ontology` / `data-foundation` / `agent-mirage`，`ui` 保持业务无关独立，`openui` 按三子路径物理隔离，`apps/patient-h5` 禁止引用职工端与重图表依赖，详见[前端架构](docs/architecture/frontend-architecture.md)。

## 人机协同与 Agent CLI

### 内置 `Clinician Assistant`（只提案与页面责任边界）

- **委托会话与只提案边界**：运行在服务端 `pi-durable` 持久化运行时中，以锁定对话岗位的委托会话调用后端，不读取、缓存或转发医生会话凭据；目录工具仅投影查询、只读预检与 `propose`（可选只读代码执行默认关闭，仅管理员开启后编排只读查询）。
- **草稿层采纳与中栏签批**：临床建议经 `clinical-changeset.propose` 进入待签批草稿层，医生在中栏原位采纳、修改与签批；不产生临床事实的第 ② 档操作经操作提议入口按管理员配置审批，工作偏好建议等非临床场景保留人工审批确认。
- **页面辅助与人工责任控件**：经 `@ui-sdk/react` UI 桥接提供读取、导航、展开、搜索与未接入单轨表单的浏览器内暂存／撤销；页面责任控件标 `data-agent-responsibility`（兼容 `data-agent-confirm`），桥接强制拒绝代点；临床右栏分离「诊疗建议」与「助手对话」并仅轻高亮辅助目标。
- **语音与可观测性**：搭配可选 `voice` 插件（云端百炼或院内 FunASR/CosyVoice，按策略受控回退 Web Speech API）；模型设置、会话上下文检查与开发反思归入设置中心或开发者工具，详见[Agent 接入与能力边界](docs/architecture/agent-integration.md)与[临床助手能力与协作指南](docs/guides/agent-capabilities.md)。

### `clinmesh` Agent CLI（单岗位受控执行）

`clinmesh` 从同一 `hisOperationCatalog` 生成全部 canonical HIS 命令和只读 FHIR R5 命令。离线发现与查看单项 schema 无需启动 Server 或凭据：

```sh
pnpm clinmesh operations list
pnpm clinmesh operations schema clinical-changeset.propose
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
  --operation-id clinical-changeset.propose \
  --idempotency-key <original-key>
```

成功默认输出 JSON（human mode 支持 `--output table`），复杂载荷经 `--input @<workspace-file>` 或 `--input -` 提交。CLI 不提供任意 URL、method/body、SQL、FHIR write、Bundle 或通用 operation invoke。

</details>

十个运行时 Agent Skills 位于 [`apps/cli/skills/`](apps/cli/skills)，覆盖 `administrator`、`registration`、`triage`、`doctor`、`billing`、`pharmacy`、`inpatient`、`followup`、`fhir` 与 `shared`，由 `clinmesh-shared` 统一约束 context、schema、幂等与恢复语义，命令路径与示例由自动化漂移测试守卫。

## 质量检查

全量主门禁覆盖包边界校验、类型检查、lint、UI 一致性检查、单元／浏览器／E2E 测试、短性能门禁、冻结验收用例校验、文档与本体校验及生产构建：

```sh
pnpm check
```

<details>
<summary>展开查看常用窄检查命令</summary>

```sh
pnpm verify:boundaries
pnpm verify:acceptance-cases
pnpm test:boot-matrix
pnpm typecheck
pnpm lint
pnpm lint:ui-consistency
pnpm test
pnpm doc-sync
pnpm verify:ontology
pnpm docs:check
pnpm acceptance:run    # 本地运行 72 条冻结自然语言验收用例（不入 CI，见 docs/TESTING.md）
pnpm --filter @clinmesh/server test
pnpm --filter @clinmesh/web test
```

</details>

## 业务本体与文档导航

仓库 Markdown 与 [`docs/ontology/outpatient/`](docs/ontology/outpatient) 是唯一可编辑事实源；[`apps/docs/public-manifest.ts`](apps/docs/public-manifest.ts) 定义公开白名单（`Public Manifest`），由 Rspress 构建为[在线交互式产品与文档门户 ↗](https://caizongyuan.github.io/clinmesh/)（覆盖互动产品落地页 `/`、研发蓝图 `/docs/`、门诊泳道演练 `/workflows/`、11 模型本体浏览器 `/ontology/`、架构探索 `/architecture/`、真实 UI 画廊 `/ui/` 与 Agent 操作面 `/agent/`），经 `.github/workflows/docs.yml` 自动部署至 GitHub Pages。

| 阅读目标 | 核心入口 |
| --- | --- |
| **新成员总览** | [产品定位与架构概览](docs/PRODUCT.md) · [医院业务全景](docs/BUSINESS.md) · [领域词表上下文地图](GLOSSARY-MAP.md) |
| **部署与实操演练** | [部署指南](docs/guides/deployment.md) · [院内接入评估清单与只读探测](docs/guides/integration-assessment.md) · [PCI 黄金病例演示](docs/guides/pci-demo.md) · [专病包制作手册](docs/guides/disease-pack-authoring.md) · [临床助手能力与协作指南](docs/guides/agent-capabilities.md) · [影像检查](docs/guides/imaging.md) · [病理切片会诊](docs/guides/pathology.md) |
| **系统与前端合同** | [系统架构导航](docs/ARCHITECTURE.md) · [系统范围与拓扑](docs/architecture/system.md) · [FHIR 与 Command 合同](docs/architecture/fhir-and-commands.md) · [Agent 接入与能力边界](docs/architecture/agent-integration.md) · [前端架构](docs/architecture/frontend-architecture.md) · [临床 UI 设计合同](docs/DESIGN.md) |
| **临床业务子域** | [门诊](docs/architecture/outpatient-workflows.md) · [住院与手术](docs/architecture/inpatient-workflows.md) · [处方与药事](docs/architecture/orders-and-pharmacy.md) · [检验检查](docs/architecture/examinations-and-reports.md) · [收费与医保](docs/architecture/billing-and-insurance.md) · [临床决策与质控](docs/architecture/clinical-decision-support.md) |
| **数据、测试与路线图** | [数据架构与素材边界](docs/DATA.md) · [测试策略](docs/TESTING.md) · [演进路线图（Planned）](docs/ROADMAP.md) |
| **工程协作与决策** | [Agent 工程开发](docs/engineering/agent-development.md) · [文档治理规则](docs/AGENTS.md) · [Issue 规格规则](docs/engineering/agents/issue-tracker.md) · [Agent Notes](docs/decisions/README.md) · [工程记忆](docs/memory/memory.md) · [研究索引](docs/research/README.md) |

## 数据与安全红线

- **两区数据合规与去标识边界**：**Zone 1（Git 仓库与公开文档门户）**永久严禁提交真实患者病例、原始第三方数据集、不可再分发参考目录与 `Case Truth`，仓库 `data/` 仅存声明式 Manifest、医院配置、[影像素材清单](data/imaging/README.md)与[病理切片素材清单](data/pathology/README.md)及小规模纯合成／CC0 夹具；**Zone 2（本机 `.data/`）**仅允许在通过 `Asset Manifest` 的 `Data Classification` 与 `De-identification Attestation` 校验后导入授权开源数据集或已完成去标识化的病例，像素与源文件永不进入 Git、日志、模型输入或业务数据库（详规见[数据架构与素材边界](docs/DATA.md)）。
- **零真实患者信息与生产凭证**：严禁提交真实患者身份、诊疗记录、医保／支付凭证或第三方密钥；`live` 模式仅限 `specialist-lite` 部署演练与院内接入联调，不接真实患者。
- **最小权限与显式审计**：Agent 工具统一采用窄 schema、受信 context binding、幂等键、预期版本、临床风险分级与完整审计，绝不提供任意 SQL、URL、FHIR Bundle 或任意 method/path/body 写工具。
- **只读研究输入隔离**：本地 `references/` 目录已被 Git 忽略，仅用于工程研究参考，不参与构建、运行时读取或公开文档门户发布。
