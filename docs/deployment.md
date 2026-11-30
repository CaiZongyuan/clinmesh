# 部署指南

本指南从 clone 开始，按顺序完成本地部署：基础运行、参考目录与指南同步、AI 与实时语音配置、启动验证，以及病例准备、影像／病理素材、Docker、生产直跑与局域网访问。只想快速体验演示工作台的读者完成步骤 1、2、5 即可登录合成账号。产品定位见仓库根 [README](../README.md)，单实例运行边界见[系统架构](architecture/system.md#部署拓扑与单实例约束)。

## 0. 前置条件

| 目标 | 需要的工具 |
| --- | --- |
| 基础运行与全量检查（步骤 1–5） | Node.js `>=24.9.0`、pnpm `11.17.0`（可由 corepack 按 `packageManager` 自动切换）、Git，首次启动可访问 cn-health Registry 与 GitHub Release |
| 临床助手与自由问诊（步骤 4） | 前端“设置 -> 模型与服务商”动态 BYOK API Key、本机已配置的 CLI 服务商（`~/.pi`、`~/.claude`、`~/.codex`）、服务端 OpenAI-compatible 环境变量，或直接开启显式 Mock 模式（固定 PCI 与专病病例包无需外部模型即可运行） |
| 实时语音（可选，步骤 4） | 阿里云百炼 `BAILIAN_TOKEN` / `DASHSCOPE_API_KEY`（未配置时自动降级浏览器 Web Speech API） |
| 容器部署（步骤 7） | Docker Engine 与 `docker compose` |

## 1. 获取代码与安装依赖

```sh
git clone <repository-url> clinmesh
cd clinmesh
pnpm install
```

依赖版本与允许执行的构建脚本均由 `pnpm-lock.yaml` 和根配置固定；6 包单仓架构不再依赖外部子模块或 Bun 工具链。

## 2. 创建环境文件

```sh
cp .env.example .env
```

已有 `.env` 时不要覆盖。Server 与数据库 CLI 自动读取当前仓库或 git worktree 根目录的 `.env`，显式 shell 环境变量优先级更高。`.env.example` 已包含 `CLINMESH_AUTH_SECRET`、`CLINMESH_CURSOR_SECRET`、`CLINMESH_DATABASE_PATH`、`CLINMESH_REFERENCE_DATABASE_PATH` 和 `CLINMESH_DEMO_PASSWORD`；服务端启动要求 `CLINMESH_DATABASE_PATH` 为持久化文件路径（禁止 `:memory:` 以保障 `pi-durable` 与主业务的 WAL 独立连接隔离）。默认 Server 监听 `127.0.0.1:51868`，Web 热更新入口监听 `127.0.0.1:51888`。

## 3. 参考目录、DRG 与指南同步

`pnpm dev:server` 和 `pnpm dev:lan` 首次启动会自动按 `reference-data.lock.json` 同步 ICD-10 诊断、药品和 `laboratory-cn` 数据集到独立的 `.data/clinmesh-reference.sqlite`，并自动启用本院检验服务快照；Server 运行期只读该库，不联网调用 `cn-health`。维护者可显式执行只读核对（如当前 `laboratory-cn@2026-09-01.r1` 应报告 `laboratory_test=84`、`laboratory_reference=96`、`laboratory_panel=15`、`laboratory_panel_member=88`）或正式同步：

```sh
pnpm reference:sync -- --check
pnpm reference:sync
```

绕过准备入口直接启动 Server 且参考库缺少当前 Release 时，进程以 `REFERENCE_RELEASE_NOT_FOUND` 失败关闭；仅显式移除 `CLINMESH_REFERENCE_DATABASE_PATH` 时才回退内置最小合成 fixture（诊断与检验为空，仅含 3 条合成药品）。

### 离线 DRG 资料核对

启动准备与 `pnpm reference:sync` 会按[离线清单](../apps/server/reference-data/drg-offline.lock.json)和[分发锁](../apps/server/reference-data/drg-distribution.lock.json)自动下载并核验五目录 r3 与 OpenDRG 固定精简包，默认安装于 `.data/drg-reference/`（物理表示、无损读取与维护制包命令见[DRG 离线资料储存合同](drg-reference-storage.md)）。已安装完整版本离线复用，准备前跨分页校验全部现存登记格式与内容哈希，缺失或损坏时在临时目录重验通过后才原子替换；用途固定为离线核对（`runtimeEnabled=false`），管理员会话可通过 `GET /api/sim/v1/reference-data/offline-inventories` 分页回读摘要（审计边界见[参考数据策略](architecture/fhir-and-commands.md#54-中国术语与参考数据策略)）。维护者核对与单独修复命令如下：

```sh
pnpm --filter @clinmesh/server drg:prepare --check
pnpm --filter @clinmesh/server drg:prepare
pnpm --filter @clinmesh/server reference-db list-inventories --database ../../.data/clinmesh-reference.sqlite --page 1 --page-size 20
pnpm --filter @clinmesh/server reference-db inventory-audit --database ../../.data/clinmesh-reference.sqlite
pnpm --filter @clinmesh/server reference-db verify --database ../../.data/clinmesh-reference.sqlite
```

### 运行时 DRG 规则启用

离线资料就绪默认不启用住院分组。`db:prepare` 在精简资料齐备时会自动按 `drg-rules-source.lock.json` 将 `clinmesh-chs-drg-30-2026-10-25.conditions-v2` 物化到 `.data/drg-rules/clinmesh-chs-drg-30-2026-10-25.conditions-v2`（也可使用绝对路径执行 `pnpm --filter @clinmesh/server drg:rules:prepare --input-root <精简资料根绝对路径> --output-directory <输出绝对路径>` 单独物化，条件编译边界见[DRG 条件分组](architecture/drg-grouping.md#规则产物与交接)）。部署审核 JSON（`clinmesh.drg-rules-review.v1`）须绑定实际 `releaseId/sourceVersion/manifestSha256/referenceReleaseId` 且 `usageTerms`、`codingCompatibility`、`sourceApplicability`、`algorithmValidation` 四项均为 `verified`（本机合成演示可直接复用已核验的 [`deployment/drg/pci-demo-review.json`](../deployment/drg/README.md)，证据见[DRG 条件核验记录](research/2026-10-25-drg-condition-verification.md)）。在根 `.env` 同时配置以下两项并重启 Server 即可开启 CHS-DRG 3.0 预分组、归档冻结与医保办核定（缺一、哈希不符或临床 Release 不匹配均启动失败）：

```dotenv
CLINMESH_DRG_RULES_DIRECTORY=.data/drg-rules/clinmesh-chs-drg-30-2026-10-25.conditions-v2
CLINMESH_DRG_RULES_REVIEW_PATH=deployment/drg/pci-demo-review.json
```

### 旧格式 DRG 登记的局部恢复

若历史参考库残留缺少 `storage` 字段的旧格式登记，启动会因不可变登记校验失败而报错退出，且单纯重下新资料不会自动清除旧记录。确认该旧登记已被当前精简快照逐逻辑文件等哈希完整替代后，先停止所有访问参考库的进程并对参考库执行 SQLite 在线一致备份，运行 `pnpm --filter @clinmesh/server drg:prepare --database <参考库绝对路径> --check` 验证当前物理包与全部原逻辑文件哈希无误，再在短 SQLite 写事务内仅删除已核实的被替代旧登记行（保留既有审计、其他登记、临床参考目录与业务数据库），最后运行 `reference-db verify` 复核无误后重启；未确认替代关系前严禁删除记录或改写旧 JSON（格式边界见[当前格式决策](decisions/implemented/simplification/2026-10-25-drg-current-format-only.md)）。

### 免费指南全文同步

<a id="冠心病资料的本地流程验证"></a>

正常启动准备会自动按[`guideline-release.lock.json`](../apps/server/reference-data/guideline-release.lock.json)、[`guideline-release-manifest.json`](../apps/server/reference-data/guideline-release-manifest.json)与[`guideline-release-overlay.json`](../apps/server/reference-data/guideline-release-overlay.json)离线核验或下载安装 58 份锁定指南快照到 `.data/clinmesh-guidelines.sqlite`（`CLINMESH_GUIDELINE_DATABASE_PATH` 可覆盖；异常中断遗留 `.prepare.lock` 时确认无准备进程后再删除；人群隔离、共享正文与检索规则见[临床决策支持与质控](architecture/clinical-decision-support.md)，schema 升级与回滚备份边界见[数据库迁移边界](architecture/storage.md#99-数据库迁移边界)，来源考证见[临床指南研究](research/2026-10-13-clinical-recommendation-guidelines.md)）。常用准备、官方注册表同步与已复核单来源恢复命令如下：

```sh
pnpm guidelines:prepare
pnpm guidelines:prepare -- --check
pnpm guidelines:prepare -- --restore-source coronary-01-2021
pnpm guidelines:sync
pnpm guidelines:sync -- --check
```

默认用途策略下固定包可检索全文为 `0`。内部测试环境可在 `.env` 显式设置 `CLINMESH_GUIDELINE_DEPLOYMENT_POLICY=internal-testing` 并重启 Server 启用锁定包中正文核验通过的可靠段落；`default` 策略下核实非商业科研用途后设置 `CLINMESH_GUIDELINE_NON_COMMERCIAL_USE=true` 仅启用 WHO 非商业许可段落。维护者对本地原始冠心病 PDF（按 `<sha256>.pdf` 放入目录并匹配 `local-guideline-sources.json`）做内部验证时，运行 `pnpm guidelines:local-sync -- --source-dir <原件目录> --database <指南库路径>` 并设置独立的 `CLINMESH_GUIDELINE_LOCAL_EVALUATION=true`。

## 4. 配置 AI Provider（患者档案必需）

内置 `pi-durable` 临床助手与患者代理支持四种模型接入模式，按请求动态解析且绝不将前端传入 API Key 落入 SQLite：

1. **前端动态 BYOK（推荐体验）**：在 Web 工作台“设置 -> 模型与服务商”配置 OpenAI-compatible / Anthropic / Gemini 的 `baseUrl`、`modelId` 与 `apiKey`，仅随当次请求 Header 注入内存态临时绑定。
2. **本机 CLI 服务商自动发现**：开发阶段默认启用 `CLINMESH_LOCAL_CLI_PROVIDERS=true`，自动发现本机 `~/.pi`、`~/.claude`、`~/.codex` 中的可用模型配置（生产或严格隔离环境可设为 `false` 关闭）。
3. **显式 Mock 模式**：零密钥离线演示与自动化测试模式，返回确定性模拟响应。
4. **服务端默认 Provider（`.env`）**：如需为患者档案生成、检验模型兜底与服务端默认问诊配置统一 OpenAI-compatible 网关（`baseURL` 须填包含 `/v1` 的实际 API 根路径；仅显式通过 CLI 发布 LOINC 候选服务时才需额外配置 `CLINMESH_AI_CATALOG_ENRICHMENT_MODEL`）：

```dotenv
CLINMESH_AI_BASE_URL=https://provider.example/v1
CLINMESH_AI_API_KEY=replace-with-local-key
CLINMESH_AI_BRIEF_MODEL=provider/brief-model
CLINMESH_AI_INVESTIGATION_MODEL=provider/investigation-model
CLINMESH_AI_CONSULTATION_MODEL=provider/consultation-model
```

固定 PCI 病例与五例心肾专病 `Authored Case Pack`（Web“模拟数据 → PCI 演示准备”或 `pnpm clinmesh admin authored-case-pack prepare`）内置版本化模板 `clinmesh-authored-template` 与分阶段 `Case Truth`，无需配置外部 AI Provider 即可跑通完整门诊与住院流程。缺少 consultation 模型且未提供 BYOK/Mock 时服务仍正常启动，仅自由问诊返回结构化 `LLM_PROVIDER_UNCONFIGURED` / `CONSULTATION_REPLY_UNAVAILABLE` 并保留医生提问供恢复后重试。

### 实时语音配置（阿里云百炼）

门诊问诊语音条优先连接服务端同源语音代理（阿里云百炼 Paraformer 实时识别 + Sambert 语音合成），密钥仅在服务端读取，支持直接配置环境变量或通过 `CLINMESH_VOICE_ENV_FILE` 指定外部 `.env` 文件：

```dotenv
DASHSCOPE_API_KEY=replace-with-bailian-key
BAILIAN_TTS_VOICE=zhitian_emo
```

未配置百炼凭证时服务正常启动，前端语音条自动降级为浏览器原生 Web Speech API。

## 5. 启动并验证

```sh
pnpm dev:server
```

`pnpm dev:server` 构建 Web、迁移 operational SQLite、准备参考与指南资料、seed 演示工作区与账号并监听 `http://127.0.0.1:51868/`（前端热更新另开终端运行 `pnpm dev:web` 访问 `http://127.0.0.1:51888/`；健康检查 `/api/health`，FHIR 元数据 `/fhir/R5/metadata`）。全部合成岗位账号共用 `.env` 中的 `CLINMESH_DEMO_PASSWORD`（默认 `ClinMesh-demo-password-2026!`）：

| 岗位 | 账户邮箱 |
| --- | --- |
| 挂号员 | `registrar@demo.clinmesh.local` |
| 分诊护士 | `triage@demo.clinmesh.local` |
| 门诊医生 | `doctor@demo.clinmesh.local` |
| 收费员 | `cashier@demo.clinmesh.local` |
| 药师 | `pharmacist@demo.clinmesh.local` |
| 住院医生 | `inpatient-doctor@demo.clinmesh.local` |
| 病区护士 | `ward-nurse@demo.clinmesh.local` |
| 病案人员 | `medical-records@demo.clinmesh.local` |
| 医保办 | `medical-insurance@demo.clinmesh.local` |
| 管理员 | `admin@demo.clinmesh.local` |

以门诊医生登录可搜索 ICD-10 目录即表示参考库生效；住院跨科室交接与药耗目录准备分别见[住院与手术流程](architecture/inpatient-workflows.md)、[处方、医嘱与药事](architecture/orders-and-pharmacy.md)及[住院 CLI Skill](../skills/clinmesh-inpatient/SKILL.md)。

## 6. Synthea 患者生成

当前主干优先使用内置的固定 PCI 演示病例与五例心肾专病 `Authored Case Pack`（通过 Web“模拟数据”页或 `pnpm clinmesh admin authored-case-pack prepare` / `pnpm clinmesh admin pci-case prepare` 离线准备并开始就诊，零外部容器依赖）。独立 Synthea Docker Compose 运行时与脚本已随新主干归档移除；关于历史 `linux/amd64` 镜像约束与兼容核验记录见[Synthea 病例来源与重放决策](decisions/implemented/architecture/2026-08-30-synthea-case-source-and-replay.md)与[macOS 兼容性核验](research/2026-10-13-synthea-macos-compatibility.md)。

## 7. 可选运行方式

### 影像素材

胸片与胸部 CT 阅片按[影像素材清单](../imaging-assets/README.md)从公开数据源拉取 DICOM 到 `.data/imaging-assets`（可用 `CLINMESH_IMAGING_ASSET_DIRECTORY` 覆盖，支持重复 `--asset <assetId>` 限定范围，经代理访问公网时加 `NODE_USE_ENV_PROXY=1`；不安装时放射服务仅显示未开展）：

```sh
pnpm imaging:sync
pnpm imaging:verify
pnpm imaging:repair
```

`imaging:repair` 从本地保留的 `sources/` 离线重建 `installed/`，修复后无需重启 Server；备份数据库时须同步备份 `sources/` 原件目录，病例影像准备与阅片操作见[影像检查使用指南](imaging.md)。

### 病理切片素材

乳腺切片病理会诊按[病理切片素材清单](../pathology-assets/README.md)独立拉取 TCGA-BRCA 公开切片到 `.data/pathology-assets`（`CLINMESH_PATHOLOGY_ASSET_DIRECTORY`，与放射素材互不依赖，支持 `--asset <assetId>` 按需安装，最大单张摄取进程内存峰值约 1.2 GB）：

```sh
pnpm pathology:sync
pnpm pathology:verify
pnpm pathology:repair
```

备份与离线修复同样以保留 `sources/` 为准（升级底层 JPEG/JPEG 2000 编解码库会改变转码哈希，须维护者重新登记），切片复核签署与病例匹配操作见[病理切片会诊使用指南](pathology.md)。

### Docker 一键启动

```sh
docker compose -f compose.yaml up -d --build
```

容器使用命名卷 `clinmesh-data` 持久化 `/var/lib/clinmesh/clinmesh.sqlite` 与 `/var/lib/clinmesh/guidelines.sqlite`（镜像内置锁定参考库与指南包，冷启动离线可用，不包含影像与病理像素；避免使用 `down -v` 误删卷数据；从指南库位于 `/opt/clinmesh/guidelines.sqlite` 的旧容器升级时须先导出一致备份再迁入新持久卷）。

### 生产构建与 Node.js 直跑

```sh
pnpm build
pnpm --filter @clinmesh/server db:migrate
pnpm --filter @clinmesh/server start
```

Server `start` 只校验 schema 版本而不隐式执行迁移，可用 `CLINMESH_HOST`、`CLINMESH_PORT`、`CLINMESH_WEB_ROOT` 覆盖监听与静态资源目录。升级前须使用在线备份 API 保存快照，恢复旧备份时必须停止旧库进程并传入最新权威库合并按日门诊号高水位（细则见[数据库运维](architecture/storage.md#database-operations)）：

```sh
pnpm --filter @clinmesh/server db:verify
pnpm --filter @clinmesh/server db:reindex
pnpm --filter @clinmesh/server db:backup --output ./.data/clinmesh-backup.sqlite
pnpm --filter @clinmesh/server db:restore --authority-database ./.data/clinmesh.sqlite --backup ./.data/clinmesh-backup.sqlite --destination ./.data/clinmesh-restored.sqlite
```

### 局域网访问 Web 开发入口

运行 `pnpm dev:lan` 会自动探测私有 IPv4（或由 `CLINMESH_LAN_IP=192.168.x.x` 显式指定）、将 Vite 绑定到 `0.0.0.0:51888` 并注入 `CLINMESH_TRUSTED_ORIGINS`，同时检查参考库状态。该入口无 HTTPS，仅限可信局域网开放防火墙 TCP `51888` 访问打印出的具体地址。

## 8. 升级与重置

<a id="共享收款的一次性开发切换"></a>

常规升级先停止 Server，运行 `db:backup` 保留一致备份，再依次执行 `db:migrate` 与 `db:verify`；日常重跑合成病例使用管理员页面的“重置数据”（Epoch reset），禁止通过删除整库替代数据库迁移（见[数据库运维](architecture/storage.md#database-operations)）。

## 模型用量

ClinMesh“设置 → 模型用量”提供跨 Epoch 用量总览、Workspace 级开关／请求数／Token／人民币上限与默认 90 天明细保留期管理，以及只读计价说明。部署维护者可通过相对 `.env` 目录的 JSON 文件配置部署级总上限（`CLINMESH_MODEL_CONTROL_PATH=.data/model-control.json`）与统一合成价表／汇率（`CLINMESH_MODEL_PRICING_PATH=.data/model-pricing.json`，单价为原币／百万 Token、最多六位小数，`model` 精确匹配请求路由），修改后重启生效：

```json
{ "enabled": true, "requests": 1000, "tokens": null, "cny": null, "automaticRetries": true }
```

```json
{
  "prices": [{ "provider": "synthetic.invalid", "model": "synthetic-model", "version": "v1", "currency": "USD", "rates": { "input": 2, "output": 4, "cacheRead": 0.5, "cacheWrite": 2, "reasoning": 4 } }],
  "exchangeRates": [{ "currency": "USD", "version": "fx-v1", "cnyPerUnit": 7 }]
}
```

当前模型入口可精确限制请求次数；若所选直接网关接口无硬输出 Token 上限，配置有限 Token 或非零人民币上限后新派发会以 `MODEL_METERING_UNAVAILABLE` 失败关闭。授权与持久账本合同分别见[模型用量查询](architecture/security-and-reliability.md#模型用量查询)和[模型调用账本](architecture/storage.md#模型调用账本)。

## 实时病历整理模型与负载验证

服务端模型请求超时统一遵循 `CLINMESH_AI_TIMEOUT_MS`（默认 60 秒，可在 `100`–`600000` 毫秒间配置），批次与来源约束见[门诊业务流程](architecture/outpatient-workflows.md)与[模型调用账本](architecture/storage.md#模型调用账本)。日常开发与验收默认使用合成 Provider 与临时数据库；任何真实模型验证或负载测试均须事先取得用户针对当次运行的明确许可，严格遵循[工程规则](../AGENTS.md)。
