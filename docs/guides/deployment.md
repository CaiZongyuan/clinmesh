# 部署指南

本指南从 clone 开始，按顺序完成本地部署：基础运行、参考目录与指南同步、AI 模型与语音配置、启动验证、影像／病理素材、生产直跑与局域网访问，以及真实诊疗世界（`live`）空库初始化、8 项部署策略、诊间单点拉起与 OpenTelemetry 可观测性配置。只想快速体验演示工作台的读者完成步骤 1、2、5 即可登录合成账号。产品定位见仓库根 [README](../../README.md)，单实例运行边界见[系统架构](../architecture/system.md#部署拓扑与单实例约束)，医院进院试点前的 11 窄端口接入评估模板与白名单只读探测命令见[院内接入评估清单与只读探测指南](integration-assessment.md)。

## 0. 前置条件

| 目标 | 需要的工具 |
| --- | --- |
| 基础运行（步骤 1–3、5） | Node.js `>=24.9.0`（`.npmrc` 开启 `engine-strict=true`，版本不符将直接中止安装；可通过 `pnpm runtime set node 24 -g`、`nvm` 或 `fnm` 切换）、pnpm `11.17.0`（可由 corepack 按 `packageManager` 自动切换）、Git；原生依赖 `better-sqlite3` 在缺少预编译产物时需本机 C++ 编译工具链（Linux `python3`/`make`/`g++` 或 macOS Xcode CLT）；配置完整参考库后的初次同步需联网访问 cn-health Registry 与 GitHub Release（下载约 300–400 MB 离线资料，经代理访问公网时加 `NODE_USE_ENV_PROXY=1`） |
| 内置临床助手与自由问诊（步骤 4） | 同上，加 OpenAI-compatible / Anthropic / Gemini API key，或本机已配置的 `pi` / `claude` / `codex` CLI 模型源（固定 PCI 与专病病例包在 `CLINMESH_DEMO_PROFILE=full-hospital` 下无需外部模型即可跑通完整门诊与住院闭环） |
| 实时语音转写与患者朗读（步骤 4） | 可选阿里云百炼 `BAILIAN_TOKEN`（兼容 `DASHSCOPE_API_KEY` 和 `bailian_api_key`，未配置时自动降级为浏览器 Web Speech API） |

## 1. 获取代码与安装依赖

```sh
git clone <repository-url> clinmesh
cd clinmesh
pnpm install
```

依赖版本与允许执行的构建脚本均由 `pnpm-lock.yaml` 和根配置固定。

## 2. 配置开发或部署环境

运行 `pnpm dev` 即可启动本地演示。源码开发启动只在 `sandbox`、非生产且 Server 监听回环或私有局域网地址时补齐缺项。首次自举时，认证密钥、游标密钥、凭据主密钥和演示口令（`CLINMESH_DEMO_PASSWORD`）分别随机生成，并与默认数据库路径 `.data/clinmesh.sqlite` 一起持久化到当前工作区 `.data/development.env`。该文件只允许当前用户读写，POSIX 权限为 `0600`，Windows 使用当前用户 ACL。重启复用原文件，启动输出仅提示口令读取位置。全接口监听地址、生产构建和 `live` 启动使用显式配置。

自定义开发配置或部署时，可从模板创建配置文件。

```sh
cp .env.example .env
```

已有 `.env` 时不要覆盖。Server 与数据库 CLI 自动读取当前仓库或 git worktree 根目录的 `.env`，显式 shell 环境变量优先级更高。`.env.example` 已包含 `CLINMESH_AUTH_SECRET`（至少 32 字符）、`CLINMESH_CURSOR_SECRET`（至少 32 字符）、`CLINMESH_DATABASE_PATH`（必须为文件型 SQLite 路径，禁止 `:memory:`）、`CLINMESH_REFERENCE_DATABASE_PATH` 和 `CLINMESH_DEMO_PASSWORD`（至少 12 字符）；默认 Server 监听 `127.0.0.1:51868`，Web 热更新入口监听 `127.0.0.1:51888`。

显式配置 `sandbox` 时，`CLINMESH_DEMO_PASSWORD` 用于初始化全部合成岗位账号，`.env.example` 提供的默认值为 `ClinMesh-demo-password-2026!`。绕过开发自举启动 `sandbox` 时，须通过 `.env` 或 shell 环境变量设置此变量。

在 `sandbox × full-hospital` 下，可通过环境变量 `CLINMESH_DEMO_PROFILE` 或 `runtime-assembly.json` 的 `demoProfile` 字段切换演示配置（`CLINMESH_DEMO_PROFILE` 优先级更高）：`m1-outpatient`（本地源码开发启动默认）统一收口首期门诊演示范围，关闭照护计划、随访工作项与运营台、随访护士岗、患者随访与结果页、长期入组与多包操作、病理会诊与住院岗位（同时禁用住院医生、病区护士、病案人员与医保办角色切换）；设为 `full-hospital` 则开放完整医院全能力。`m1-outpatient` 仅允许用于 `sandbox × full-hospital`，在 `live` 或其他预设组合下启动将直接拒绝。详见[首期门诊演示配置决策](../decisions/implemented/architecture/2026-12-17-m1-demo-profile-configuration.md)。

## 3. 参考目录、DRG 与指南同步

`pnpm dev`、`pnpm dev:server` 与 `pnpm dev:lan` 共用开发数据库准备。配置了 `CLINMESH_REFERENCE_DATABASE_PATH` 时，首次启动会自动按 `data/manifests/reference-data.lock.json` 同步 ICD-10 诊断、药品和 `laboratory-cn` 数据集到独立的 `.data/clinmesh-reference.sqlite`，并自动启用本院检验服务快照（总计需下载约 300–400 MB 参考目录、DRG 离线包与指南快照，耗时约数分钟；通过代理访问公网时在命令前设置 `NODE_USE_ENV_PROXY=1`）；Server 运行期以 `readonly: true` 只读挂载该库、不联网调用 `cn-health`，默认在启动期执行 `CLINMESH_REFERENCE_VERIFY_MODE=metadata` 轻量校验（核验迁移版本/校验和、离线清单登记哈希与发布元数据）。需要启动期强制复核全库 `PRAGMA integrity_check`、`foreign_key_check` 与全量流式 `contentHash` 时，可在 `.env` 或命令行设置 `CLINMESH_REFERENCE_VERIFY_MODE=full`，维护者也可随时显式执行只读核对（如当前 `laboratory-cn@2026-09-01.r1` 应报告 `laboratory_test=84`、`laboratory_reference=96`、`laboratory_panel=15`、`laboratory_panel_member=88`）或正式同步：

```sh
pnpm reference:sync -- --check
pnpm reference:sync
```

开发态复用已验证的本地资料。某类资料缺失且对应资料源不可达时，该类输出一行跳过状态。未配置、尚未创建或未发布临床目录的参考库会使开发沙箱启用内置种子 `clinmesh-preview-reference-seed-v1`。该发布在独立的内存 Reference SQLite 中导入和校验，覆盖三套官方专病包及门诊闭环。已同步全量参考库时，配置参考库路径并重启 Server，运行时会选用组合发布。显式配置的参考库已登记其他发布、但找不到所选发布号时，启动报告 `REFERENCE_RELEASE_NOT_FOUND`。生产 Server 与 `live` 按各自部署配置启动。

### 离线 DRG 资料核对

启动准备与 `pnpm reference:sync` 会按[离线清单](../../data/manifests/drg-offline.lock.json)和[分发锁](../../data/manifests/drg-distribution.lock.json)自动下载并核验五目录 r3 与 OpenDRG 固定精简包，默认安装于 `.data/drg-reference/`（物理表示、无损读取与维护制包命令见[DRG 离线资料储存合同](../architecture/drg-reference-storage.md)）。准备前始终跨分页校验参考库内全部现存登记的格式与内容哈希；当已存在与当前离线锁完全匹配的不可变登记时，常规重复启动通过物理索引、锁定逻辑覆盖与全部物理对象流式 SHA-256 校验离线复用，缺失或损坏时在临时目录经全量逻辑核验通过后才原子替换；用途固定为离线核对（`runtimeEnabled=false`），管理员会话可通过 `GET /api/his/v1/reference-data/offline-inventories` 分页回读摘要（审计边界见[参考数据策略](../architecture/fhir-and-commands.md#54-中国术语与参考数据策略)）。维护者全量核对、强制复核与单独修复命令如下：

```sh
pnpm --filter @clinmesh/server drg:prepare --check
pnpm --filter @clinmesh/server drg:prepare --full-verify
pnpm --filter @clinmesh/server drg:prepare
pnpm --filter @clinmesh/server reference-db list-inventories --database ../../.data/clinmesh-reference.sqlite --page 1 --page-size 20
pnpm --filter @clinmesh/server reference-db inventory-audit --database ../../.data/clinmesh-reference.sqlite
pnpm --filter @clinmesh/server reference-db verify --database ../../.data/clinmesh-reference.sqlite
```

### 运行时 DRG 规则启用

离线资料就绪默认不启用住院分组。`db:prepare` 在精简资料齐备时会自动按 `data/manifests/drg-rules-source.lock.json` 将 `clinmesh-chs-drg-30-2026-10-25.conditions-v2` 物化到 `.data/drg-rules/clinmesh-chs-drg-30-2026-10-25.conditions-v2`（也可使用绝对路径执行 `pnpm --filter @clinmesh/server drg:rules:prepare --input-root <精简资料根绝对路径> --output-directory <输出绝对路径>` 单独物化，条件编译边界见[DRG 条件分组](../architecture/drg-grouping.md#规则产物与交接)）。部署审核 JSON（`clinmesh.drg-rules-review.v1`）须绑定实际 `releaseId/sourceVersion/manifestSha256/referenceReleaseId` 且 `usageTerms`、`codingCompatibility`、`sourceApplicability`、`algorithmValidation` 四项均为 `verified`（本机合成演示可直接复用已核验的 [`apps/server/config/drg/pci-demo-review.json`](../../apps/server/config/drg/README.md)，证据见[DRG 条件核验记录](../research/2026-10-25-drg-condition-verification.md)）。在根 `.env` 同时配置以下两项并重启 Server 即可开启 CHS-DRG 3.0 预分组、归档冻结与医保办核定（缺一、哈希不符或临床 Release 不匹配均启动失败）：

```dotenv
CLINMESH_DRG_RULES_DIRECTORY=.data/drg-rules/clinmesh-chs-drg-30-2026-10-25.conditions-v2
CLINMESH_DRG_RULES_REVIEW_PATH=apps/server/config/drg/pci-demo-review.json
```

### 旧格式 DRG 登记的局部恢复

若历史参考库残留缺少 `storage` 字段的旧格式登记，启动会因不可变登记校验失败而报错退出，且单纯重下新资料不会自动清除旧记录。确认该旧登记已被当前精简快照逐逻辑文件等哈希完整替代后，先停止所有访问参考库的进程并对参考库执行 SQLite 在线一致备份，运行 `pnpm --filter @clinmesh/server drg:prepare --database <参考库绝对路径> --check` 验证当前物理包与全部原逻辑文件哈希无误，再在短 SQLite 写事务内仅删除已核实的被替代旧登记行（保留既有审计、其他登记、临床参考目录与业务数据库），最后运行 `reference-db verify` 复核无误后重启；未确认替代关系前严禁删除记录或改写旧 JSON（格式边界见[当前格式决策](../decisions/implemented/simplification/2026-10-25-drg-current-format-only.md)）。

### 免费指南全文同步

<a id="冠心病资料的本地流程验证"></a>

正常启动准备会自动按[`guideline-release.lock.json`](../../data/manifests/guideline-release.lock.json)、[`guideline-release-manifest.json`](../../data/manifests/guideline-release-manifest.json)与[`guideline-release-overlay.json`](../../data/manifests/guideline-release-overlay.json)离线核验或下载安装 58 份锁定指南快照到 `.data/clinmesh-guidelines.sqlite`（`CLINMESH_GUIDELINE_DATABASE_PATH` 可覆盖；异常中断遗留 `.prepare.lock` 时确认无准备进程后再删除；人群隔离、共享正文与检索规则见[临床决策支持与质控](../architecture/clinical-decision-support.md)，schema 升级与回滚备份边界见[数据库迁移边界](../architecture/storage.md#99-数据库迁移边界)，来源考证见[临床指南研究](../research/2026-10-13-clinical-recommendation-guidelines.md)）。常用准备、官方注册表同步与已复核单来源恢复命令如下：

```sh
pnpm guidelines:prepare
pnpm guidelines:prepare -- --check
pnpm guidelines:prepare -- --restore-source coronary-01-2021
pnpm guidelines:sync
pnpm guidelines:sync -- --check
```

开发沙箱在指南原文库缺失时，按官方专病包的版本指纹、来源文件哈希、版本、页码、定位及引文哈希核对知识主张和主题引文。能力矩阵显示「锚点指纹核验」。将指南原文库挂载到 `CLINMESH_GUIDELINE_DATABASE_PATH` 并重启 Server 后，状态切到「完整原文核验」，逐条执行既有指南用途、人群和原文匹配门禁。指纹清单的生成和检查步骤见[专病包制作手册](disease-pack-authoring.md#6-校验)。

默认用途策略下固定包可检索全文为 `0`。内部测试环境可在 `.env` 显式设置 `CLINMESH_GUIDELINE_DEPLOYMENT_POLICY=internal-testing` 并重启 Server 启用锁定包中正文核验通过的可靠段落；`default` 策略下核实非商业科研用途后设置 `CLINMESH_GUIDELINE_NON_COMMERCIAL_USE=true` 仅启用 WHO 非商业许可段落。维护者对本地原始冠心病 PDF（按 `<sha256>.pdf` 放入目录并匹配 `data/manifests/local-guideline-sources.json`）做内部验证时，运行 `pnpm guidelines:local-sync -- --source-dir <原件目录> --database <指南库路径>` 并设置独立的 `CLINMESH_GUIDELINE_LOCAL_EVALUATION=true`。

<a id="4-配置-ai-provider患者档案必需"></a>

## 4. 配置 AI 模型与语音交互（可选）

固定 PCI 病例与五例心肾专病 `Authored Case Pack`（Web“模拟数据 → PCI 演示准备”或 `clinmesh admin authored-case-pack prepare`）内置版本化模板 `clinmesh-authored-template` 与分阶段 `Case Truth`，无需配置外部 AI 模型即可跑通完整门诊与住院流程。

### AI 模型（内置临床助手与虚拟患者问诊）

- **前端直配、服务端加密凭据与本地 CLI 发现**：登录后在“设置 → 模型与服务商”选择 `openai-compatible`、`anthropic`、`gemini`、`mock` 或本机已安装的 `pi` / `claude` / `codex` CLI 模型源，并测试连通性。个人模型与语音 API Key 经 AES-256-GCM 加密写入服务端独立凭据文件。客户端推理端点仅在允许自带密钥的 `sandbox` 中接受公网 HTTPS 地址。接入本机 Ollama / vLLM 或局域网模型网关时，参照[服务端端点登记](#服务端端点登记)配置服务端默认端点或登记院内端点，再重启服务。宿主机本地 CLI 发现默认关闭（`CLINMESH_LOCAL_CLI_PROVIDERS=false`），同时受 `deploymentPolicy.localCliCredentials` 控制（`sandbox` 仅开发模式默认开启，`live` 默认关闭），凭证仅留在服务端回合内存中。
- **服务端凭据主密钥与密钥轮换**：凭据文件默认存于运行数据目录 `.data/server-credentials.enc.json`（可通过 `CLINMESH_CREDENTIALS_PATH` 覆盖，与业务 SQLite 与 `runtime-assembly.json` 物理分离，文件权限 `0600`），使用环境变量 `CLINMESH_CREDENTIAL_MASTER_KEY`（至少 32 字符）经 HKDF-SHA256 派生 AES-256-GCM 密钥。本地源码开发启动在 `.data/development.env` 生成并持久化缺失的主密钥。`sandbox` 模式下未显式配置 `CLINMESH_CREDENTIAL_MASTER_KEY` 时（含 `pnpm dev:server` 与生产构建直跑 `pnpm --filter @clinmesh/server start` 之间切换），服务端统一按现有 `server-credentials.enc.json` 的 `activeKeyVersion` 在 `.data/development.env`（仅读取主密钥，不加载开发态认证或演示口令）与历史 `.data/.dev-credential-master-key` 之间匹配复用正确密钥，不会因残留 `.dev-credential-master-key` 遮蔽开发主密钥；若现有密文文件与候选密钥均不匹配，服务端拒绝生成新密钥文件并确定返回 `CREDENTIAL_MASTER_KEY_MISMATCH`，仅在全新的空沙箱运行目录内自动生成 `.dev-credential-master-key`（权限 `0600`）。`live` 模式默认关闭 `byok-model-keys` 且完全忽略两份沙箱本地文件，必须由部署方通过环境变量提供主密钥，缺失时凡需解密凭据的模块拒绝启动（`CREDENTIAL_MASTER_KEY_REQUIRED`）。轮换主密钥时：先将新密钥配置到 `CLINMESH_CREDENTIAL_MASTER_KEY`、旧密钥保留在 `CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS`（服务运行期间按条目 `keyVersion` 解密旧密文并用新密钥写入新条目），随后执行重加密命令并移除旧密钥：

```sh
CLINMESH_CREDENTIAL_MASTER_KEY="<新主密钥>" \
CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS="<旧主密钥>" \
pnpm credentials:reencrypt -- --file "$PWD/.data/server-credentials.enc.json"
```

若配置的主密钥与密文文件不匹配，服务端与 CLI 均返回确定性错误 `CREDENTIAL_MASTER_KEY_MISMATCH`，不会静默覆盖或丢弃既有凭据（命令转发至 `pnpm --filter @clinmesh/server credentials:reencrypt`，显式传入 `--file` 时须使用仓库根目录绝对路径如 `"$PWD/.data/server-credentials.enc.json"`，确保与服务端 `.env` 指向同一文件）。
- **服务端默认配置（`.env`）**：在 `.env` 配置 OpenAI 兼容端点作为默认后端模型源（`baseURL` 须填包含 `/v1` 的实际 API 根路径；`CLINMESH_AI_BASE_URL`、`CLINMESH_AI_API_KEY`、`CLINMESH_AI_BRIEF_MODEL` 与 `CLINMESH_AI_INVESTIGATION_MODEL` **四项必须同时配置**，缺项或仅填 `CLINMESH_AI_CONSULTATION_MODEL` 会导致启动校验失败；单次生成默认超时 60 秒，`CLINMESH_AI_TIMEOUT_MS` 可在 `100`–`600000` 间覆盖）：

```dotenv
CLINMESH_AI_BASE_URL=https://provider.example/v1
CLINMESH_AI_API_KEY=replace-with-local-key
CLINMESH_AI_BRIEF_MODEL=provider/brief-model
CLINMESH_AI_INVESTIGATION_MODEL=provider/investigation-model
CLINMESH_AI_CONSULTATION_MODEL=provider/consultation-model
```

缺少 consultation 模型时服务仍正常启动，仅自由问诊返回 `CONSULTATION_REPLY_UNAVAILABLE` 并保留医生提问供恢复后重试。

### 语音识别与合成（阿里云百炼）

录音文件试用默认关闭。仅在 `sandbox` 启用百炼 STT 且允许云语音时，可显式配置 `CLINMESH_VOICE_FILE_TRIAL=true` 后重启。责任医生在“听写与口述 → 环境听写”选择单声道 16 kHz PCM16 标准 WAV（44 字节文件头，最多 30 秒），逐次确认患者同意后交北京地域 `paraformer-v2` 转写。仅限已授权外发的合成录音。禁止真实患者资料、生产及压测使用。[百炼临时地址](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)有效 48 小时，取消无法撤回已上传内容。转写失败时仍可文字输入。

门诊问诊与临床助手输入框内置语音听写（Paraformer realtime v2 16 kHz）与患者语音朗读（Sambert 10 款精选音色），在 `.env` 或前端“设置 → 模型与服务商 → 语音交互”配置百炼密钥即可启用（也可使用 `DASHSCOPE_API_KEY` 或 `bailian_api_key`，同一来源内优先使用 `BAILIAN_TOKEN`）：

```dotenv
BAILIAN_TOKEN=replace-with-bailian-api-key
BAILIAN_WORKSPACE=
BAILIAN_TTS_VOICE=sambert-zhida-v1
# 可选：指向本机共享 .env 文件路径以复用 BAILIAN_TOKEN
# CLINMESH_VOICE_ENV_FILE=
```

未配置 `BAILIAN_TOKEN` 且未保存个人服务端加密语音密钥时，仅在插件启用、配置已成功读取且部署策略允许时使用浏览器 Web Speech API；配置加载中、失败或插件关闭均不先行启动浏览器识别或合成。现有环境变量 `BAILIAN_TTS_VOICE` 保留云音色配置；设置页依据服务端独立的 STT/TTS 能力与通用音色工作，不再按模型名判断引擎。旧云音色偏好不在当前能力列表中时按自动选声处理，不传给其他提供方；不支持的语速调整在界面明确不可用，直接请求不支持的合成选项返回 `400 VOICE_OPTION_UNSUPPORTED`。

识别临时结果与提交都保留逐句定稿和时间状态；已知时间仅来自上游本次音频会话内的相对整数毫秒。停止、结束超时或断连时已经收到的未定稿尾句可继续供医生人工口述；没有完整上游起止时间时明确为时间未知，浏览器原生识别同样不补造时间。这些尾句及其他时间未知的句段不能作为环境听写事实或查体出处；取消、切换患者及卸载则丢弃未提交内容。完整来源合同见[语音端口](../architecture/agent-integration.md#会话作用域模型路由与语音端口)。

### 院内语音（FunASR 2pass 与 CosyVoice）

STT 与 TTS 独立选择 `bailian`、院内提供方或 `disabled`；未显式选择时保留百炼配置行为。下面的部署使用服务端登记的 speech 端点，不需要百炼 token。`live` 的 `voice` 插件默认关闭，先由管理员在模块装配中显式启用，再重启应用；保持 `cloudAndBrowserVoice=false`，不会打开浏览器识别或合成出口。

```dotenv
CLINMESH_ON_PREM_SPEECH_ENDPOINTS=asr=ws://127.0.0.1:10095,tts=http://127.0.0.1:50000/inference_sft
CLINMESH_VOICE_STT_PROVIDER=funasr
CLINMESH_VOICE_STT_ENDPOINT_ID=asr
CLINMESH_VOICE_TTS_PROVIDER=cosyvoice
CLINMESH_VOICE_TTS_ENDPOINT_ID=tts
CLINMESH_VOICE_UPSTREAM_TIMEOUT_MS=30000
CLINMESH_VOICE_FINISH_TIMEOUT_MS=5000
```

`CLINMESH_VOICE_STT_PROVIDER` 可为 `bailian` / `funasr` / `disabled`，`CLINMESH_VOICE_TTS_PROVIDER` 可为 `bailian` / `cosyvoice` / `disabled`。仅配置一种院内能力时把另一种设为 `disabled`，设置页会分别报告识别和合成可用性。端点 ID 必须属于 `CLINMESH_ON_PREM_SPEECH_ENDPOINTS`；识别要求 WS/WSS，合成要求 HTTP/HTTPS，TTS 登记地址必须是完整的 `/inference_sft` 路由。可选 `CLINMESH_VOICE_STT_TOKEN` 与 `CLINMESH_VOICE_TTS_TOKEN` 只由服务端配置，经 `Authorization: Bearer` 发给各自端点，适用于前置院内认证网关；不接受浏览器提供的院内凭据。连接超时范围为 100–120000 ms，停止等待范围为 50–10000 ms。

支持范围固定为以下官方协议，服务模型、权重及离线安装包由部署方另行准备：

- **FunASR `v1.4.29` C++ Runtime 2pass**：按[官方部署参数](https://github.com/modelscope/FunASR/blob/v1.4.29/runtime/docs/SDK_advanced_guide_online.md)运行 `run_server_2pass.sh`，配置本地 Paraformer online/offline、FSMN VAD、CT punctuation 模型目录及 `--port 10095`。有院内 TLS 时使用 WSS；只在隔离的回环网络中可用 `--certfile 0` 配合 WS。ClinMesh 按[官方 WS 协议](https://github.com/modelscope/FunASR/blob/v1.4.29/runtime/docs/websocket_protocol.md)发送 `mode=2pass`、`wav_format=pcm`、`audio_fs=16000`、`chunk_size=[5,10,5]`、`chunk_interval=10`、`itn=true` 及随机 `wav_name`，随后发送单声道小端 PCM16 二进制帧，停止发送 `is_speaking=false`。WS 握手不请求子协议，兼容该 C++ Runtime 不选择或回显 `Sec-WebSocket-Protocol` 的行为；二进制音频帧不依赖 `binary` 子协议。协议没有独立应用层握手确认，连接成功并发出配置后才回送职工 `ready`。同一连接按顺序输出 online 增量和对应 offline 句末修订；online 不提交为定稿，offline 替换活动句段并只提交一次。使用 C++ Runtime 的非负整数 `index` 合并同句两阶段并抑制同编号重发，不同编号即使文本相同、时间未知也分别保留。停止后接受[锁定版本实现](https://github.com/modelscope/FunASR/blob/v1.4.29/runtime/websocket/bin/websocket-server-2pass.cpp)发送的 `text=""`、`is_final=true`、匹配 `wav_name` 且缺省 `mode` 的结束包，正常释放连接并保留尾句；未停止时或缺模式的非空结果仍拒绝。可靠的 `timestamp`（JSON 字符串或数组）或 `stamp_sents` 起止必须是本次音频会话的相对整数毫秒，且不得超过本连接已发送 PCM16 样本对应的音频时长；绝对时间、越界区间及其他非法值保留文本并标未知。样本数只用于验证上界，不据此补造或截断上游起止。缺少 `index` 时仅以可靠声学起点识别重复与迟到修订；没有身份和时间的输出按句顺序交付，不按文本相同合并不同句。协议不支持跨句乱序修订、累计全文 online 或离线 OpenAI 文件转录接口。
- **CosyVoice 官方 FastAPI `inference_sft`**：服务代码锁定到 [`074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc`](https://github.com/QwenAudio/CosyVoice/blob/074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc/runtime/python/fastapi/server.py)，使用本地 `CosyVoice-300M-SFT` 权重，启动命令为 `python runtime/python/fastapi/server.py --port 50000 --model_dir /受控模型目录/CosyVoice-300M-SFT`。只支持 `POST application/x-www-form-urlencoded` 的 `tts_text` 和预置 `spk_id`，返回单声道 22050 Hz 小端 PCM16；适配器加 RIFF/WAV 头供现有播放器播放。通用音色 `warm-female` 映射 `中文女`（默认），`standard-male` 映射 `中文男`。不发送语速、音高、音量、人口学或声音克隆参数；仅提供 zero-shot 的 CosyVoice2/3 默认权重不属于此 SFT 配置的兼容范围。每次文本最多 1000 字符，PCM 最多 10 MiB，空值、奇数字节及非 PCM 内容类型拒绝。服务端不跟随任何 HTTP/WS 重定向。

两项服务只向 ClinMesh 后端开放。服务端复用 speech 类别登记及地址守卫，连接时检查 DNS 实际解析结果，链路本地、元数据、未指定及保留禁段不能因登记而放行。`live` 的 HTTP 与 WS 升级请求头、WS start 和已保存个人语音凭据均不能选择 workspace 或客户端地址；任何此类选择在接触上游前拒绝。超时、非法协议、上游认证失败与断连返回稳定 `VOICE_*` 错误，不回传上游错误正文、认证材料或口述文本。缺失能力或服务失败时，只在配置和当前已知策略均允许时回退浏览器；能力矩阵未知时不启动浏览器语音，策略撤销时立即停止已有浏览器识别与合成并重新读取服务端能力，允许的院内能力继续独立裁决。院内可用本身不会授予浏览器出口。

连通性核验先在受控环境启动两项服务并登记端点，重启已显式启用 `voice` 的 ClinMesh，登录职工设置页核对“识别可用 · 合成可用”和“浏览器语音回退已关闭”；若浏览器此前保存过百炼业务空间，先点“清除本地业务空间”，移除旧覆盖并自动重读能力；此操作只清除本地 workspace，其他语音偏好及服务端凭据保留，云配置输入仍遵守部署策略。分别试用持续收音、按住口述和合成试听。关闭任一服务时该次操作应停止并保留人工输入，禁止探测云端或浏览器 API。自动验证使用受控协议服务而不运行推理：定向服务端测试覆盖 live HTTP/WS、取消与失败；`pnpm verify:prod-artifacts` 在隔离目录仅装配生产制品和已安装运行依赖，经真实生产入口验证两种院内适配器；浏览器 CI 覆盖问诊、助手和设置入口及零浏览器回退。实际模型质量及硬件容量不由这些协议测试证明。

无论是否配置服务端 `BAILIAN_TOKEN`（含仅由前端请求头传入密钥的 BYOK-only 部署），`ServerConfig` 均无条件启用语音并发与分层速率护栏（超限统一返回 `429` + `Retry-After` 与标准 JSON 错误信封），可通过以下可选环境变量按需调整（均为有界正整数）：

| 环境变量 | 默认值 | 允许范围 | 作用 |
| --- | --- | --- | --- |
| `CLINMESH_VOICE_STT_MAX_CONCURRENT_PER_USER` | `2` | `1–1000` | 单账号 `WS /api/voice/stt` 最大并发听写连接数 |
| `CLINMESH_VOICE_STT_MAX_CONCURRENT_GLOBAL` | `16` | `1–10000` | 实例全局 `WS /api/voice/stt` 最大并发听写连接数 |
| `CLINMESH_VOICE_STT_IDLE_TIMEOUT_MS` | `90000` | `100–600000` | 听写连接空闲超时毫秒数（超时返回 `VOICE_IDLE_TIMEOUT` 并关闭 `4008`） |
| `CLINMESH_VOICE_STT_MAX_CONTROL_PER_MIN` | `30` | `1–6000` | 单账号每分钟 STT JSON 控制帧（`start`/`commit`）持续速率上限 |
| `CLINMESH_VOICE_STT_CONTROL_BURST` | `10` | `1–1000` | 单账号 STT JSON 控制帧突发桶容量 |
| `CLINMESH_VOICE_STT_MAX_AUDIO_BYTES_PER_SEC` | `96000` | `1024–10485760` | 单连接二进制 PCM 音频持续带宽上限（字节／秒，正常 16 kHz PCM 约 `32000`） |
| `CLINMESH_VOICE_STT_AUDIO_BURST_BYTES` | `256000` | `1024–20971520` | 单连接二进制 PCM 音频突发字节缓冲 |
| `CLINMESH_VOICE_STT_MAX_AUDIO_FRAMES_PER_SEC` | `80` | `1–10000` | 单连接二进制音频帧持续帧率上限（兼容 `AudioWorklet` 与 48/96 kHz `ScriptProcessorNode`） |
| `CLINMESH_VOICE_STT_AUDIO_BURST_FRAMES` | `120` | `1–20000` | 单连接二进制音频突发帧数缓冲 |
| `CLINMESH_VOICE_TTS_MAX_CONCURRENT_PER_USER` | `2` | `1–1000` | 单账号 `POST /api/voice/tts` 最大并发合成请求数 |
| `CLINMESH_VOICE_TTS_MAX_CONCURRENT_GLOBAL` | `16` | `1–10000` | 实例全局 `POST /api/voice/tts` 最大并发合成请求数 |
| `CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_PER_USER` | `30` | `1–6000` | 单账号每分钟 TTS 合成请求上限 |
| `CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_GLOBAL` | `120` | `1–60000` | 实例全局每分钟 TTS 合成请求上限 |

## 5. 启动并验证

```sh
pnpm dev
```

`pnpm dev` 通过 Turbo 缓存按需构建 Web（构建输入一致时与 `pnpm build` / `pnpm check` 共享缓存）、迁移 operational SQLite、准备参考与指南资料、seed 演示工作区与账号并监听 `http://127.0.0.1:51868/`。不同开发与运行入口的端口及依赖关系如下：

| 场景 | 命令 | 默认入口 | 说明与端口关系 |
| --- | --- | --- | --- |
| 快速体验 / 后端开发 | `pnpm dev`（或 `pnpm dev:server`） | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建 Web、准备并核验参考／DRG／指南资料后以 `tsx watch` 启动 Hono 后端（直接托管 Web 静态资源），单终端即可完整使用（前端改动不会热更新） |
| 后端日常快速热启动 | `pnpm dev:server:fast` | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建 Web、仅执行数据库迁移检查（`db:prepare --migrations-only`）并以 `tsx watch` 启动后端，适合离线参考／DRG／指南资料已就绪后的日常开发重启 |
| 前后端联调（前端热更新） | 终端 1 `pnpm dev:server`，终端 2 `pnpm dev:web` | `http://127.0.0.1:51888/` | `dev:web` 仅运行 Vite HMR 并将 `/api` 与 `/fhir` 代理至 `127.0.0.1:51868`，不能脱离 `dev:server` 独立运行；联调前端时统一访问 `51888`（`51868` 仍保留静态构建入口） |
| 局域网后端入口（无 watch） | `pnpm --filter @clinmesh/server dev:prepared` | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建前端、执行同一套数据库和资料准备，再无 watch 启动后端，供 `dev:lan` 复用 |
| 局域网体验 | `pnpm dev:lan` | `http://<局域网IP>:51888/` | 单终端一体化拉起后端（`dev:prepared`）与 Vite（`0.0.0.0:51888`），勿与 `pnpm dev:server` 同时运行以免端口冲突 |

启动后可执行 `curl http://127.0.0.1:51868/api/health` 核验返回 `{"service":"clinmesh-server","status":"ok","fhirVersion":"5.0.0"}`（FHIR 元数据位于 `/fhir/R5/metadata`，需登录后访问）。下表列出合成岗位账号。口令读取方式见[开发或部署环境配置](#2-配置开发或部署环境)。

| 岗位 | 账户邮箱 | 默认配置（`m1-outpatient`） |
| --- | --- | --- |
| 挂号员 | `registrar@demo.clinmesh.local` | 可用 |
| 分诊护士 | `triage@demo.clinmesh.local` | 可用 |
| 门诊医生 | `doctor@demo.clinmesh.local` | 可用 |
| 收费员 | `cashier@demo.clinmesh.local` | 可用 |
| 药师 | `pharmacist@demo.clinmesh.local` | 可用 |
| 住院医生 | `inpatient-doctor@demo.clinmesh.local` | 关闭（需 `full-hospital`） |
| 病区护士 | `ward-nurse@demo.clinmesh.local` | 关闭（需 `full-hospital`） |
| 病案人员 | `medical-records@demo.clinmesh.local` | 关闭（需 `full-hospital`） |
| 医保办 | `medical-insurance@demo.clinmesh.local` | 关闭（需 `full-hospital`） |
| 随访护士 | `followup@demo.clinmesh.local` | 关闭（需 `full-hospital`） |
| 管理员 | `admin@demo.clinmesh.local` | 可用 |

全新数据库初始不包含待诊患者。本地源码开发默认启用 `m1-outpatient` 演示配置（见[步骤 2](#2-配置开发或部署环境)），默认首次体验路径如下：以门诊医生 `doctor@demo.clinmesh.local` 登录，在工作台点击**“选择黄金案例”**发起两例冠心病评估演练之一（自动交接并默认亲自体验预问诊 `/p/previsit` 与 AI 患者，等待检查期间自动快进虚拟时钟，见[仿真、病例与素材](../architecture/simulation.md#103-场景定义)；可搜索 ICD-10 目录即表示参考库生效）。如需体验固定 PCI 病例、住院、心肾专病病例包、病理会诊、照护计划、随访工作项与随访护士、患者随访与结果页或长期入组与多包操作，请先设置 `CLINMESH_DEMO_PROFILE=full-hospital`（或在 `runtime-assembly.json` 将 `demoProfile` 设为 `"full-hospital"`，见[步骤 2](#2-配置开发或部署环境)）并重启 Server，再以 `admin@demo.clinmesh.local` 登录“模拟数据”准备固定 PCI 病例或心肾专病病例包（无需外部 AI 模型即可走通完整闭环）。如需体验内置临床助手或语音问诊，在页面“设置 → 模型与服务商”选择 `mock` 或配置 BYOK 密钥与语音交互。住院跨科室交接与药耗目录准备分别见[住院与手术流程](../architecture/inpatient-workflows.md)、[处方、医嘱与药事](../architecture/orders-and-pharmacy.md)及[住院 CLI Skill](../../apps/cli/skills/clinmesh-inpatient/SKILL.md)。

<a id="6-synthea-患者生成"></a>

## 6. 病例准备与可选运行方式

### 专病病例包与固定 PCI 准备

需先按[步骤 2](#2-配置开发或部署环境)切至 `CLINMESH_DEMO_PROFILE=full-hospital` 并重启 Server。管理端“模拟数据 → PCI 演示准备”与 `clinmesh admin authored-case-pack prepare` 提供零模型依赖的固定 PCI 病例与五例心肾专病 `Authored Case Pack` 准备，覆盖门诊、住院、手术与出院随访完整闭环（详见 [PCI 黄金病例演示](pci-demo.md)与[仿真、病例与素材](../architecture/simulation.md#103-场景定义)）。如需快速体验住院每日照料与健康监测、7 天趋势图、标准三测单与病区全景看板，可在空白病区点击同一页面的**“准备住院监护演示病例（3 床）”**（或运行 `clinmesh admin inpatient-monitoring-demo prepare`），系统将经真实命令与虚拟时钟自动占用默认病区全部 3 张床位（1床周秀兰、2床赵德明 7 天演变高危、3床林建国平稳恢复）；若需保留空床测试其他入院流程，请先重置演练或单独准备专病病例包。

### 影像素材

胸片与胸部 CT 阅片按[影像素材清单](../../data/imaging/README.md)从公开数据源拉取 DICOM 到 `.data/imaging-assets`（可用 `CLINMESH_IMAGING_ASSET_DIRECTORY` 覆盖，支持重复 `--asset <assetId>` 限定范围，经代理访问公网时加 `NODE_USE_ENV_PROXY=1`；不安装时放射服务仅显示未开展）：

```sh
pnpm imaging:sync
pnpm imaging:verify
pnpm imaging:repair
```

`imaging:repair` 从本地保留的 `sources/` 离线重建 `installed/`，修复后无需重启 Server；备份数据库时须同步备份 `sources/` 原件目录，病例影像准备与阅片操作见[影像检查使用指南](imaging.md)。

### 病理切片素材

乳腺切片病理会诊按[病理切片素材清单](../../data/pathology/README.md)独立拉取 TCGA-BRCA 公开切片到 `.data/pathology-assets`（`CLINMESH_PATHOLOGY_ASSET_DIRECTORY`，与放射素材互不依赖，支持 `--asset <assetId>` 按需安装，最大单张摄取进程内存峰值约 1.2 GB）：

```sh
pnpm pathology:sync
pnpm pathology:verify
pnpm pathology:repair
```

备份与离线修复同样以保留 `sources/` 为准（升级底层 JPEG/JPEG 2000 编解码库会改变转码哈希，须维护者重新登记），切片复核签署与病例匹配操作见[病理切片会诊使用指南](pathology.md)。

### 生产构建与 Node.js 直跑

```sh
pnpm build
pnpm --filter @clinmesh/server db:migrate
pnpm init:reference-data   # 可选：首次部署或更新离线资料时显式执行 DRG 离线参考同步与指南准备（等价于 pnpm --filter @clinmesh/server init:reference-data）
pnpm --filter @clinmesh/server start
```

Server `start` 仅启动编译后的服务端进程（`node dist/index.js`），只校验 schema 版本而不隐式执行迁移，也不在启动前执行 DRG 离线参考同步或指南准备，使离线／断网环境在参考数据就绪（或未配置参考库进入合成 fixture 模式）后可直接启动；需要基于构建产物显式初始化离线 DRG 参考与临床指南时单独执行 `pnpm init:reference-data`（转发至 `pnpm --filter @clinmesh/server init:reference-data`，依次运行 `node dist/drg-reference-sync.js` 与 `node dist/guideline-prepare.js`）。启动时可用 `CLINMESH_HOST`、`CLINMESH_PORT`、`CLINMESH_WEB_ROOT` 覆盖监听与静态资源目录。升级前须使用在线备份 API 保存快照，恢复旧备份时必须停止旧库进程并传入最新权威库合并按日门诊号高水位（细则见[数据库运维](../architecture/storage.md#database-operations)）：

```sh
pnpm --filter @clinmesh/server db:verify
pnpm --filter @clinmesh/server db:reindex
pnpm --filter @clinmesh/server db:backup --output ./.data/clinmesh-backup.sqlite
pnpm --filter @clinmesh/server db:restore --authority-database ./.data/clinmesh.sqlite --backup ./.data/clinmesh-backup.sqlite --destination ./.data/clinmesh-restored.sqlite
```

### 局域网访问 Web 开发入口

运行 `pnpm dev:lan` 会自动探测私有 IPv4（或由 `CLINMESH_LAN_IP=192.168.x.x` 显式指定）、将 Vite 绑定到 `0.0.0.0:51888` 并注入 `CLINMESH_TRUSTED_ORIGINS`，同时检查参考库就绪状态。该入口无 HTTPS，仅限可信局域网开放防火墙 TCP `51888` 访问打印出的具体地址。

## 7. 升级与重置

<a id="共享收款的一次性开发切换"></a>

常规升级先停止 Server，运行 `db:backup` 保留一致备份，再依次执行 `db:migrate` 与 `db:verify`；日常重跑合成病例使用管理员页面的“重置数据”（Epoch reset），禁止通过删除整库替代数据库迁移（见[数据库运维](../architecture/storage.md#database-operations)）。

## 8. 真实诊疗世界（`live`）初始化、部署策略、诊间拉起与可观测性

> **重要安全边界（不得用于真实患者试点）**：真实诊疗世界（`live`）当前仅用于**单机部署演练与院内接口接入联调**。仅在 W4、W5 的 `live` 交付演练均通过后，才由负责人单独决定是否允许试点；当前**真实世界（`live`）严禁用于真实患者试点、临床生产接诊或写入未脱敏真实患者信息（PHI）**。

> **签批预演容量限制**：内部命令在内存副本上试跑，复制开销随业务库体积增长。部署演练应分别评估主库写锁、端到端延迟和内存占用。熔断后退回静态预检，演练时不能把降级当成完整预演通过。详见[预演合同](../architecture/clinical-workflows.md#预演与执行)。

### 患者通道公网边界

`pnpm build` 包含独立的 `apps/patient-h5/dist`，单独构建用 `pnpm --filter @clinmesh/patient-h5 build`。服务端默认从该目录挂载 `/p/`（包含预问诊 `/p/previsit`、检查结果 `/p/results` 与院后随访 `/p/followup`；在默认演示配置 `m1-outpatient` 下，`/p/results` 与 `/p/followup` 返回 `404` 仅保留 `/p/previsit`，核验全部患者页需先切至 `CLINMESH_DEMO_PROFILE=full-hospital`），可用 `CLINMESH_PATIENT_ROOT` 指定独立绝对路径。缺包或资源缺失时返回 404。职工签发检查结果取得的 `entryPath` 需拼接受信患者站点的 HTTPS 源，完整链接只交给本次患者，不写入日志。重放签发回执无法恢复链接。

在安装 Chromium 的构建环境运行 `pnpm verify:patient-entry`，用临时库及合成外部回报验证手机、平板触控视口和微信 UA 模拟。该验收不代表微信真机覆盖。通过代理部署后，在公网侧对 `/p/results` 发起无令牌 GET 检查中文入口、`no-referrer` 和 `no-store`。检查 `/p/assets/missing.js` 为 404、无 Cookie 的 `/api/patient-channel/results` 拒绝访问，并确认 `/`、`/api/auth/context`、`/api/his/v1/identity/patient-channel/entries` 与 `/fhir/R5/metadata` 均由代理直接拒绝。保留患者 API 的 `X-Patient-Page` 请求和响应头。

`live` 的公网反向代理只允许患者页面 `/p/*` 和患者接口 `/api/patient-channel/*`，未部署的路径保持关闭。使用 HTTPS，保留并配置受信 Origin；禁止公开职工端、认证、签发、FHIR、管理和渠道回调入口，禁止记录请求体、响应体与 Cookie。通道限流使用直连地址，不信任客户端转发头；共用代理时还需在代理侧按真实来源地址限流，并评估共享出口配额。详见[患者通道认证](../architecture/security-and-reliability.md#患者通道认证)。

### 真实世界空库初始化与首次启动

真实世界不安装演示场景、不写入合成账号，且严禁设置 `CLINMESH_DEMO_PASSWORD`。首次部署必须在持久化空 SQLite 文件上执行 `pnpm --filter @clinmesh/server live:init`（禁止 `:memory:`），原子创建唯一 `world_mode = 'live'` 工作区、唯一常驻 Epoch、常驻场景运行、`wall` 模式业务时钟、4 个系统主体（`actor-system-background` 与检验／放射／病理系统主体）、基础医院机构／科室／病区与首位已激活管理员：

```sh
# 在仓库根目录执行（pnpm --filter 会切入 apps/server 目录，必须使用绝对路径对齐根目录 .data/）
pnpm --filter @clinmesh/server live:init \
  --database "$PWD/.data/clinmesh-live.sqlite" \
  --admin-email admin@hosp.example \
  --admin-name "信息科管理员" \
  --hospital-id org-hosp-01 \
  --hospital-name "示例试点医院" \
  --department dept-cardio:心内科 \
  --ward ward-cardio-1:心内一病区:dept-cardio
```

- **支持的初始化参数**：必填 `--database`（可由 `CLINMESH_DATABASE_PATH` 兜底；因 `pnpm --filter @clinmesh/server` 工作目录为 `apps/server`，请传绝对路径如 `"$PWD/.data/clinmesh-live.sqlite"`，确保与服务端根目录 `.env` 指向同一数据库文件）、`--admin-email`、`--admin-name`；可选 `--workspace-id`、`--workspace-name`、`--hospital-id`、`--hospital-name`、`--department-id`（管理员所属科室 ID）、`--department-name`、`--department <id:name>`（可重复）、`--ward <id:name:deptId>`（可重复）与 `--busy-timeout-ms`（`1–60000`，可由 `CLINMESH_BUSY_TIMEOUT_MS` 兜底）。
- **口令传递红线**：首位管理员密码（12–128 位，不设字符类别限制）仅支持交互式终端隐显输入（确认两次）或标准输入（`stdin` 首行）传入；显式拒绝 `--admin-password`、`--password`、`-p` 及环境变量 `CLINMESH_ADMIN_PASSWORD`、`CLINMESH_DEMO_PASSWORD`、`CLINMESH_INITIAL_ADMIN_PASSWORD`。
- **装配配置与首次启动**：在同一仓库根目录 `.data/` 下（即数据库文件同级目录，或 `CLINMESH_RUNTIME_ASSEMBLY_PATH` 显式指向该绝对路径）准备 v2 装配配置 `"$PWD/.data/runtime-assembly.json"`，将 `worldMode` 设为 `"live"`、`capabilityScope` 设为 `"specialist-lite"`、可选 `preset` 设为 `"p-01"` / `"p-02"` / `"p-03"`、`paymentGatePolicy` 设为 `"external"`，启用对应预设的核心与业务模块（全部 8 个可选插件默认关闭）。随后移除 `CLINMESH_DEMO_PASSWORD`，在仓库根 `.env` 中配置 `CLINMESH_DATABASE_PATH=.data/clinmesh-live.sqlite`（与初始化使用的 `"$PWD/.data/clinmesh-live.sqlite"` 一致）、`CLINMESH_RUNTIME_ASSEMBLY_PATH=.data/runtime-assembly.json`、`CLINMESH_AUTH_SECRET`、`CLINMESH_CURSOR_SECRET` 与 `CLINMESH_CREDENTIAL_MASTER_KEY`（≥32 字符），运行 `pnpm build && pnpm --filter @clinmesh/server start` 经主入口 `createClinMeshServerRuntime` 直接启动。
- **启动前零写入拒绝守卫**：打开业务库之前服务端先以只读方式校验装配配置与数据库一致性：世界不一致抛出 `WORLD_MODE_MISMATCH`，组合 `live × full-hospital` 抛出 `LIVE_FULL_HOSPITAL_NOT_ALLOWED`，检测到 `CLINMESH_DEMO_PASSWORD` 抛出 `LIVE_DEMO_PASSWORD_FORBIDDEN`，未初始化或缺少已激活管理员抛出 `LIVE_ADMINISTRATOR_REQUIRED`；上述拒绝均不进入安全模式，对数据库与配置文件保持零字节写入。
- **职工账号创建与激活**：首位管理员登录工作台设置页或通过人类 CLI 执行 `clinmesh admin staff-accounts create --input @staff-account.json --idempotency-key <key> --yes`（纯人类操作，禁止任何 Agent Grant 调用），为职工选定科室（医院本级标示“全院出诊”，住院医生与病区护士必选病区）并获取 24 小时一次性激活码（数据库仅存 SHA-256 哈希，回执与日志零明文）；职工访问 `/activate#code=...`（前端读取 Fragment 后立即擦除地址栏）自行设置至少 12 位口令完成激活，管理员始终不接触职工口令。

### live 会话库与常规恢复

`live` 经可信世界与管理员校验后使用两个 SQLite 文件，会话路径默认为主库绝对路径追加 `.sessions.sqlite`，可由 `CLINMESH_SESSION_DATABASE_PATH` 指定。备份或转换 CLI 可传 `--session-database`，未传时读取同一环境变量；恢复时该参数指定新会话目标，`--authority-session-database` 指定现役会话来源（默认读取该环境变量，再回退至现役主库路径追加后缀），用于保护来源文件及其 WAL/SHM 保留路径。`sandbox` 保留同文件独立连接，内存测试共享驱动。两个 live 连接都读回 FULL、checkpoint 阈值 1000 页、checkpoint 后日志保留值 64 MiB；长读者阻塞时 WAL 可以超过此值。

旧 live 单文件库先排空任务并停止 Server、后台任务及全部外部写者，再运行离线转换。已应用迁移必须全部为本版本已知且校验和正确；尚有待应用迁移的旧库可先拆分，再运行 `db:migrate`，避免迁移前备份与拆分相互阻塞。`--confirm writers-stopped` 是运维对写者已停的声明，命令不会代为停止进程。转换复制并校验完整运行时表、索引、文档历史、分支、任务与分配状态，完成目标发布后在主库事务中退役旧运行时表。身份登录、临床权威、提议、回执和模型用量留主库。新建且从未存在运行时表的库可正常初始化；旧库即使会话为空，也须通过离线转换明确确认。

```sh
pnpm --filter @clinmesh/server db session-split --database "$PWD/.data/clinmesh-live.sqlite" --confirm writers-stopped
pnpm --filter @clinmesh/server db:backup --database "$PWD/.data/clinmesh-live.sqlite" --output "$PWD/.data/live-backup-set"
pnpm --filter @clinmesh/server db:restore --authority-database "$PWD/.data/clinmesh-live.sqlite" --backup "$PWD/.data/live-backup-set" --destination "$PWD/.data/clinmesh-live-restored.sqlite"
```

生产构建入口为 `node apps/server/dist/database-cli.js`，使用相同子命令和参数。live 的 `--output` 是新的备份集目录，清单最后发布；不接受单个 live 主库文件恢复。在线备份使用独立只读事务固定各自快照，依次备份会话库、主库，允许其他连接继续提交，两个时点可能不同；只读快照不持有写锁，但会延迟 WAL 回收。恢复先停止旧 Server；备份目录中两份 SQLite 基础文件旁若存在 WAL/SHM 即拒绝，不消费清单未登记的日志。工具将清单文件独占复制到隔离 staging，核对副本 SHA-256 后仅打开副本，再核验 schema、世界与库身份及主库全状态哈希，以现役权威逐日合并计数。旧权威永久退休；计数变化时只有两张发号表可变，计数未变时完整哈希也一致。成功后将服务端主库路径切到输出主库，使用自定义会话目标时同步配置其路径。

目标文件之间不得互为父子路径，也不得占用主库、会话库、完成标记或来源库的 WAL/SHM 路径；转换目标若残留任何 sidecar 即拒绝，不消费旧日志。`<主库路径>.session-store.json` 是配对完成标记，禁止手写或用同名空文件补齐。标记或会话文件缺失、错配、主库残留旧运行时表均拒绝启动。转换失败保留来源旧表；如已出现目标或标记，先保全来源与残留文件，离线核验后将未完成目标和标记移入隔离位置，再使用新的目标路径执行，禁止启动旧版本继续双写。备份缺件或缺少清单视为未完成，不得用同名文件静默补齐。

恢复第二文件或完成标记失败时输出 `REGISTRATION_NUMBER_RECOVERY_UNVERIFIED`，保留候补位置与诊断。已退休旧权威继续退休，半套目标不可启动；由负责人安排离线核验和后续发布，禁止重新激活旧权威或覆盖目标。来源不可达时仅按[显式灾备接管](#live-灾备权威接管)执行；可达但身份不符、损坏或已退休的权威不得伪装为失联。已退休库可备份留证，但该备份不能用于常规重新激活，恢复在退休现役权威之前拒绝它。

live 每次启动先隔离旧会话，在主库自身恢复完成后逐会话核查引用和绑定；通过者恢复，缺对象、错归属、非法或旧元数据、无法按原回执补齐的收集意图会持久标为不可恢复。历史按原权限可读，可新建对话；不可恢复会话的模型、HIS、UI／审批信号、等待／睡眠、后台及子任务均不能续跑，继续、重试或重新登录不能绕过。会话查询返回状态和稳定原因，临床界面只显示历史只读及新建对话提示。核查不会重发原命令，也不会因对象已关闭或修订变化而直接隔离。存储合同见[数据库运维](../architecture/storage.md#database-operations)，引用与入口合同见[Agent 接入](../architecture/agent-integration.md#内置临床助手运行时pi-durable)，理由见[会话引用核查决策](../decisions/implemented/architecture/2026-12-10-session-clinical-references-and-resume-checks.md)。

### live 灾备权威接管

主机全毁、现役发号权威不可达时，只允许离线运维 CLI 对完整 live 备份集显式接管。接管前必须由运维完成以下步骤并在变更工单中留证；任一条件无法确认时停止接管：

1. 旧节点断电并物理断网，旧盘、镜像和可启动介质封存，标记禁止上线发号。
2. 排查并停用其他恢复实例、旧快照启动任务与自动拉起配置，确认本次输出是唯一接管实例。
3. 记录隔离操作、确认人、执行者及工单／证据引用；确认声明须涵盖旧节点隔离封存和唯一实例。CLI 只验证声明非空并留日志，无法侦测失联旧盘、远程退休旧盘或证明没有其他离线副本。
4. 通知实际接入方：灾后新号为 `CM-OP-R<完整小写恢复代次UUID>-YYYYMMDD-流水`，完整 UUID 不得截短，流水至少六位且可增长。确认 API/FHIR 标识、检索、界面换行、复制、打印及接入方存储与校验能保真传递；历史号码和原幂等回执不改写。

用全新输出路径执行，并把 stdout 的 JSON 保存为受控外部恢复报告；报告可能包含运维材料引用，不放入公开仓库。`--authority-database` 可指向已确认不可达的旧路径，省略也可接管；存在可达权威时必须给出实际路径，不能通过省略或改写路径替代人工隔离。可达的损坏、身份不符、已退休权威不能走失联分支；可信可达权威应使用上一节常规恢复。

```sh
pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/server db:restore \
  --backup "$PWD/.data/live-backup-set" \
  --destination "$PWD/.data/clinmesh-disaster-restored.sqlite" \
  --takeover disaster-recovery \
  --reason "主机损毁，按批准工单接管" \
  --executed-by "运维执行者" \
  --isolation-confirmation "确认人；工单及证据引用；旧节点断电断网、旧盘封存；其他实例已停、唯一接管已确认" \
  > "$PWD/.data/disaster-recovery-report.json"
```

生产入口 `node apps/server/dist/database-cli.js restore` 使用相同参数。缺少显式模式返回 `RESTORE_AUTHORITY_TAKEOVER_REQUIRED`，缺隔离声明返回 `RESTORE_ISOLATION_CONFIRMATION_REQUIRED`；理由与执行者同样必填。不得传入自行指定的 UUID、恢复代次或安全间隔。

核验报告的 `sourceStateHash` 等于成套清单的全哈希。接管前三表投影从已通过文件 SHA 和全哈希检查的来源另算；接管后的 `protectedStateHash` 排除且仅排除权威、计数器、接管日志三表，不能拿清单原先排除两张发号表的 `protectedStateHash` 直接比较。日志参与默认 canonical，接管后的 `canonicalStateHash` 仅保存于外部报告，避免包含自身的循环哈希。报告还记录备份集、主文件 SHA、新旧权威、代次、人工确认、补齐日期范围和重绑定后会话 SHA／逻辑校验信息。

候补先全部验证，再同事务改变权威、代次、逐日计数摘要和日志；主库配对元数据、会话版本化身份和最后完成标记同步绑定新权威。两份文件及标记均发布成功后才切换 Server 路径启动，沿用主库恢复、逐会话引用核查、隔离及通过者续跑顺序。换权威不会解除不可恢复状态。跨日、重启和后续常规备份恢复保留恢复代次；再次灾备生成新代次，仍须重新完成人工隔离与唯一实例确认。

接管开始后的失败返回 `RESTORE_AUTHORITY_TAKEOVER_FAILED` 并保留候补路径；保全错误、报告、备份与残留目标，交负责人离线核验，不启动半套、不手写标记、不覆盖重试，也不把旧盘重新设为 active。旧盘找回仅在受控只读环境核查，禁止重新上线发号；发现重复接管实例时立即停写、隔离并升级处置，禁止自行拼库或改写历史号码／审计。常规恢复已退休的旧权威继续不可逆退休。

自动化合成演练只证明确认必填、日志、号码、哈希、配对及恢复门禁，不证明机房物理条件。实际物理隔离、封存、唯一接管和下游适配按工单记录人工证据；完整离线交付包及整套交付演练由交付流程集成，本节单项验证不替代它们。

### 8 项部署策略与能力矩阵

v2 装配配置 `.data/runtime-assembly.json` 的可选 `deploymentPolicy` 字段统一管控 8 项外发与凭据边界；缺省时按 `worldMode` 自动应用下表默认值（真实世界默认全部关闭，保证未显式放行前零外发出口开启）：

| 策略键（`DEPLOYMENT_POLICY_KEYS`） | JSON 字段 | 含义 | `sandbox` 默认 | `live` 默认 |
| --- | --- | --- | --- | --- |
| `external-llm` | `externalLlm` | 调用院外大模型（关闭时仍放行 `CLINMESH_ON_PREM_LLM_ENDPOINTS` 登记的院内推理端点） | 允许（`true`） | 关闭（`false`） |
| `cloud-and-browser-voice` | `cloudAndBrowserVoice` | 云语音（阿里云百炼）与浏览器内置语音识别／合成 | 允许（`true`） | 关闭（`false`） |
| `remote-distribution` | `remoteDistribution` | 远端分发推送与拉取（`remote-distribution` 插件） | 允许（`true`） | 关闭（`false`） |
| `local-file-export` | `localFileExport` | 导出到本机文件（CSV、会话、产物、画布导出；支持 `localFileExportAllowedRoles` 按岗位白名单例外） | 允许（`true`） | 关闭（`false`） |
| `plugin-write-business-db` | `pluginWriteBusinessDb` | 插件把数据写出业务库（启用 `collaboration-canvas` 前置条件） | 允许（`true`） | 关闭（`false`） |
| `byok-model-keys` | `byokModelKeys` | 自带模型密钥（BYOK）录入与使用 | 允许（`true`） | 关闭（`false`） |
| `local-cli-credentials` | `localCliCredentials` | 读取宿主机本机命令行工具凭证（`pi` / `claude` / `codex`） | 仅开发模式允许 | 关闭（`false`） |
| `external-agent-grants` | `externalAgentGrants` | 签发外部智能体 `Agent Capability Grant` | 允许（`true`） | 关闭（`false`） |

管理员人类可在「设置 → 模块与数据包」或经 `GET/PUT /api/his/v1/admin/deployment-policy`（CLI：`clinmesh admin deployment-policy get` / `clinmesh admin deployment-policy update --input @deployment-policy.json --idempotency-key <key> --yes`，`high-risk-write`，写入留审计并写盘，保存模块装配时保留既有策略）调整策略；全体已登录职工可经 `GET /api/assembly/v1/capabilities` 读取最小能力矩阵（含 11 端口实时 `syncStatus`、8 插件启停态、8 项策略生效态与 `launchSignature`）。任何被策略关闭的出口在服务端返回 `403 DEPLOYMENT_POLICY_DISABLED`，界面如实提示“已被部署策略关闭”。服务端加密凭据存储与主密钥轮换配置见[步骤 4 服务端凭据主密钥与密钥轮换](#4-配置-ai-模型与语音交互可选)。

### 服务端端点登记

`live` 的推理、单据识别与语音端点均由部署方通过服务端默认配置或端点登记提供。即使启用 `byok-model-keys`，请求或已存个人凭据中的推理 Base URL 与语音上游工作空间也会返回 `403 DEPLOYMENT_POLICY_DISABLED`。启用自带密钥的 `sandbox` 客户端可使用公网 HTTPS 推理端点。回环、私网与其他受限地址（含 DNS 解析结果）由 SSRF 守卫拒绝，服务端私网白名单只用于服务端选定的目标。

| 环境变量 | 条目格式 | 示例 |
| --- | --- | --- |
| `CLINMESH_ON_PREM_LLM_ENDPOINTS` | HTTP／HTTPS URL | `http://10.10.0.20:8000/v1` |
| `CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS` | URL 或 `<id>=<url>`，支持 HTTP／HTTPS | `ocr=http://10.10.0.21:8080/ocr` |
| `CLINMESH_ON_PREM_SPEECH_ENDPOINTS` | URL 或 `<id>=<url>`，支持 HTTP／HTTPS／WS／WSS | `asr=ws://10.10.0.22:8080/asr` |

各变量以逗号分隔条目。启动时校验协议和地址，拒绝内嵌用户名或密码、云元数据、链路本地、保留及未指定地址。诊断标注变量名和条目序号。登记端点可使用院内私网地址，按类别视为院内端点，适用的云端或院外调用开关不限制登记端点。服务端私网主机白名单 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 支持 `host`、`host:port`、`*.domain` 与 IPv4／IPv6 CIDR。

**公网出口代理（`NODE_USE_ENV_PROXY=1`）**：在需要经出口代理访问公网大模型或阿里云百炼云语音的环境中，启动 Server 时设置 `NODE_USE_ENV_PROXY=1` 及标准 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`（兼容小写 `https_proxy` / `http_proxy` / `no_proxy`，仅支持 `http://` 与 `https://` 代理，不支持 `socks5://` / `ALL_PROXY`）；未设置或非 `1` 时全部保持直连。所有命中 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS`、上述已登记院内端点或 `NO_PROXY` 的请求以及院内只读接口探测始终直连。代理派发前仍执行本地 DNS 公网校验与重定向守卫（若宿主机启用了 Clash/TUN Fake-IP 将域名解析到 `198.18.0.0/15`，需为模型与语音域名关闭 Fake-IP 或提供真实公网解析）；代理配置非法或不可达时严格失败关闭且不静默回退直连，详见[安全与可靠性](../architecture/security-and-reliability.md#8-项部署策略服务端加密凭据与能力矩阵)。

### 诊间单点拉起（Clinician SSO Launch）签名与内嵌配置

`POST /api/his/v1/launch/context-exchange` 承接院内 HIS／EMR 发起的单次短效签名票据拉起（载荷对齐 SMART App Launch 2.2.0 上下文语义，独立强制 `exp - iat <= 60s`、`jti` 在 `launch_ticket_jti` 原子消费防重放，重放返回 `401 LAUNCH_TICKET_REPLAYED`；部署服务器须启用院内 NTP 时间同步）。验签默认仅接受非对称 `RS256` / `ES256`（支持 `kid` 轮换），对称 `HMAC-SHA256` 仅在显式开启降级时启用并在启动日志与能力矩阵 `launchSignature` 中如实标注 `hmac-degraded`：

| 环境变量 | 默认值 | 作用与约束 |
| --- | --- | --- |
| `CLINMESH_LAUNCH_ISSUERS` | 无（未配置则拉起关闭） | 逗号分隔的可信签发方（`iss`）列表；配置任意验签密钥源或开启降级时**必填** |
| `CLINMESH_LAUNCH_AUDIENCE` | `CLINMESH_PUBLIC_ORIGIN` 或 `http://<HOST>:<PORT>` | 票据预期受众（`aud`） |
| `CLINMESH_LAUNCH_JWKS_URL` | 无 | 远端非对称 JWKS URL（HTTP/HTTPS，支持 `kid` 轮换刷新） |
| `CLINMESH_LAUNCH_JWKS_FILE` | 无 | 本机部署方 JWKS JSON 文件路径（按文件指纹热感知轮换） |
| `CLINMESH_LAUNCH_JWKS_JSON` | 无 | 内联 JWKS JSON 字符串（`{"keys":[...]}`，自动过滤对称 `oct` 键） |
| `CLINMESH_LAUNCH_PUBLIC_KEY_FILE` | 无 | 本机 PEM SPKI 公钥文件路径（可配 `CLINMESH_LAUNCH_PUBLIC_KEY_KID` 与 `CLINMESH_LAUNCH_PUBLIC_KEY_ALG=RS256\|ES256`） |
| `CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED` | `false` | 设为 `true` 显式开启 `HMAC-SHA256` 降级，必须同时提供 `CLINMESH_LAUNCH_HMAC_SECRET`（≥32 字节）或 `CLINMESH_LAUNCH_HMAC_SECRET_FILE` |
| `CLINMESH_LAUNCH_CLOCK_TOLERANCE_SECONDS` | `5` | 时钟偏差容差秒数（整数 `0–5`；不放宽 `exp - iat <= 60s` 独立上限） |
| `CLINMESH_LAUNCH_FRAME_ANCESTORS` | 无 | 跨站 iframe 内嵌允许的 `https://` 父页面源白名单（逗号分隔、禁止通配符；新页签拉起签发 `SameSite=Lax`，跨站内嵌须走 HTTPS 网关并签发 `SameSite=None; Secure; Partitioned` 与对应 `frame-ancestors` CSP） |
| `CLINMESH_LAUNCH_TRUST_PROXY` | `false` | 经院内 HTTPS 反向代理终止 TLS 时设为 `true`，信任最右跳 `X-Forwarded-Proto` / `Forwarded` 协议头 |

### 专病包制品安装与备份

正式安装使用人类管理员的 `clinmesh admin disease-packs install --input @pack-install.json --idempotency-key <key> --yes` 或 `POST /api/his/v1/admin/disease-packs/install`。JSON 只含 `archiveBase64`，为完整 v2 tar.gz 归档的规范 Base64；服务端在解码前限制编码长度，解码后再限制归档为 16 MiB，并执行归档安全校验、当前受信签名验证、兼容性检查、不可变键/历史算子锁检查和真实沙箱制品考卷。`live` 拒绝未签名制品；`sandbox` 仅接收明确无签名且清单 `signingKeyId=null` 的开发包。无效或不受信签名不能降级，信任等级只能由服务端决定；旧目录、原始对象注入和旧考卷/激活路径也不能绕过 live 信任边界。作者构建及签名见[制作手册](disease-pack-authoring.md#离线作者构建签名与校验)。

兼容性按服务端包声明的实际平台版本、当前工作区已安装依赖和实际选用参考发行版检查；清单的术语/参考依赖可显式标 `optional: true`，缺失时保存在安装时兼容快照的 `missingOptionalDependencies`（类别、实际标识及要求版本）中，安装与版本查询都如实返回；未标可选或标 `false` 的缺失依赖仍以 `PACK_INCOMPATIBLE` 拒绝。历史清单不补入 optional 字段，历史兼容快照允许没有该诊断数组。包依赖支持严格 SemVer 下界或不透明版号的精确匹配，不猜测任意版号的先后；资料依赖以发行版 `releaseId` 或其中 `sourceId` 定位，版本可精确匹配实际发行标识，也可对实际 SemVer 使用版本范围；`*` 表示接受该真实来源的任意已安装版本。内置最小参考种子只代表它自己，不能满足全量发行版声明；缺失条件以 `422 PACK_INCOMPATIBLE` 列出，不自动下载。`clinmesh admin disease-packs versions list [--pack-id <pack-id>]` 或 `GET /api/his/v1/admin/disease-packs/versions` 只列当前工作区的安装证据、内容键和署名。安装不启用，不能以查询中的最后一项或安装先后决定当前生效版本。随服务发布的官方包在模块端口连接完成后，使用内置发现入口的精确字节快照，复用相同兼容检查、制品考卷和文件发布流程，按工作区登记为 `builtin` 预装版本，安装署名可为空；引导登记版本/资产，并在首次范围转换时保真保存已存在的内置当前项（不覆盖人工记录），不物化临床患者。重启按已核验的精确历史版本恢复当前项，后加载的升级目录不能抢占；管理员通过独立范围启停入口选择当前项。历史内置信任仅从已登记且严格校验的不可变版本证据恢复，普通请求或注入对象的 trustLevel 仍不能授信。

制品先在运行数据目录的 `disease-pack-artifacts/disease-packs/.staging-*` 中完整核验和刷盘，再以内容哈希无覆盖原子发布为 `disease-pack-artifacts/disease-packs/<contentHash>.tar.gz`，最后在短 SQLite 事务内复核版本和历史算子锁并登记版本、回执及审计。故障残留但未登记的文件不会被发现为可用包；同键重试会优先恢复原回执，否则核验并复用相同制品，绝不覆盖冲突字节。同包 ID/版本的内容身份和算子实现锁覆盖节点内全部工作区及所有历史版本；修改内容须升包版本，修改算子实现须升算子版本，不提供删除或改写历史入口。

启用使用 `clinmesh admin disease-packs enable --input @pack-enable.json --idempotency-key <key> --yes`；输入包含 `packId`、已安装 `packVersion`、`scope`（全院为 `{"kind":"hospital"}`，科室为 `{"kind":"department","departmentCode":"<当前医院目录代码>"}`）及 `expectedRevision`。创建修订为 0，修改使用版本查询中相应 `enablements` 的已读修订号；409 `PACK_ENABLEMENT_REV_CONFLICT` 须重新读取核对。停用使用 `disable`，同样带范围和修订，保留版本及署名。科室明确停用覆盖全院启用，全院停用保留明确科室启用；作用范围跨 Epoch 保留，不改写病例覆盖、退出或阶段审计。超时先以原键查 `command receipt get`，启停与安装均按工作区、原操作者和原岗位跨 Epoch 恢复。

升级前保留原数据库及所有旧目录/归档。服务启动先校验旧按 Epoch 激活的精确原件、批准指纹（含可识别 v1 形态）、实际署名与当前信任，登记全部历史版本；只有当前 Epoch 的明确批准决定全院当前项，关闭 Epoch 的较晚时间不覆盖当前项。验证和文件发布结束后，单事务写入版本/启用、版本化完成证据并退役旧激活表。`PACK_LEGACY_CONVERSION_FAILED` 或 `PACK_LEGACY_CONVERSION_CONFLICT` 表示转换尚未完成：保留旧库、诊断中的包/版本/原来源，补回原制品或核对冲突后重新启动。live 非内置历史包仍须有效受信签名，不以迁移升信任；不要删除失败记录或手工填写完成标记。成功后旧激活操作和恢复入口不可用，改走安装与范围启停。

**数据库和全部历史制品文件共同构成备份必需资产。** 在受控停写窗口内，先完成 SQLite 一致备份，再复制已登记版本引用的全部 `disease-pack-artifacts/disease-packs/` 归档；恢复候补必须同时带回数据库和同一内容键下的完整字节，启动会按持久引用重建精确版本集合并重新核验文件。缺件、损坏或身份不符会拒绝启动，不能改指向另一个版本或重新联网取包。不要仅复制 SQLite 后宣称专病包备份完整；现有数据库备份命令不会自动打包该目录。安装超时或提交失败时先按原幂等键查回执，再提交同一输入续跑，禁止以换键、覆盖文件或改库解除冲突。

### 专病包受信发布者配置

部署方在启动服务前，通过 `CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS` 提供 JSON 数组，或通过 `CLINMESH_DISEASE_PACK_TRUSTED_PUBLISHERS_FILE` 指定同样内容的本地只读文件，两者互斥。文件相对服务启动目录解析，建议使用绝对路径并以只读挂载或文件权限交付；服务只读取，不写回。省略配置表示没有外部受信发布者，不会从网络下载公钥。示例结构如下，`publicKey` 替换为部署方核验过的 Ed25519 SPKI PEM 公钥：

```json
[
  {
    "publisher": "hospital-reviewed-publisher",
    "keyId": "release-key-2026",
    "algorithm": "Ed25519",
    "publicKey": "-----BEGIN PUBLIC KEY-----\n<SPKI 公钥 Base64>\n-----END PUBLIC KEY-----\n"
  }
]
```

同一发布者可按不同 `keyId` 并列配置轮换公钥；制品清单与签名文件的密钥编号必须相同。重复的发布者/编号（即使公钥相同）、冲突公钥、错算法、私钥、非法公钥或配置源冲突均以 `PACK_TRUST_CONFIG_INVALID` 拒绝启动，诊断不含配置原文、密钥或文件位置。公钥变更由部署方修改配置并重启生效。私钥只留作者离线签名环境，不放进服务器配置、制品或仓库。

管理员可通过 `clinmesh admin disease-packs trusted-publishers list` 或 `GET /api/his/v1/admin/disease-packs/trusted-publishers` 核对发布者、编号、算法及 SPKI DER 的 SHA-256 指纹。查询沿用管理员查询身份规则，只返回公开摘要；无新增、修改、删除密钥的业务操作。离线构建、签名、校验及制品考卷见[专病包制作手册](disease-pack-authoring.md#离线作者构建签名与校验)。正式安装与资产备份见[专病包制品安装与备份](#专病包制品安装与备份)，范围启停边界见[临床决策支持](../architecture/clinical-decision-support.md#临床事实总账与可插拔专病包底座)。

### 接入评估清单、白名单只读探测与入站可靠性配置

试点接入评估的 11 端口检查表、JSON 起草模板、白名单只读探测安全边界与 CLI 操作详见[院内接入评估清单与只读探测指南](integration-assessment.md)。服务端部署相关的关键环境变量如下：

- `CLINMESH_INTEGRATION_PROBE_ENDPOINTS`：逗号分隔的白名单只读探测端点（支持 `<url>` 或 `<id>=<url>`，禁止内嵌口令与云元数据／链路本地禁址）；配合 `CLINMESH_ON_PREM_LLM_ENDPOINTS` 与院内私网 FQDN 白名单 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 共同约束 `admin.integration-assessment.probe`（`POST /api/his/v1/admin/integration-assessment/probe`）。
- `CLINMESH_INBOUND_DEAD_LETTER_RETENTION_DAYS`：入站死信原始二进制报文（存于 `BlobStorePort`）保留天数，默认 `30`（允许范围 `1–3650`）；到期清扫删除原文文件并保留元数据与 `payload_sha256`。管理员可经 `clinmesh admin inbound {sources,dead-letters,backfill}` 监控游标、触发按编号补拉与处置死信。

### OpenTelemetry 埋点、结构化日志与独立 `/metrics` 监听

服务端内置 `ClinMeshTelemetry`（OpenTelemetry JS 手工埋点 + Pino 关联脱敏日志 + `ClinMeshMetricsRegistry` Prometheus 低基数指标），覆盖 HTTP 入口、`CommandExecutor`、`SqliteUnitOfWork`、`OutboxDispatcher`、内核入站可靠性管线、全部 11 类窄端口与 `agent-runtime`。所有追踪属性与日志字段均受集中白名单过滤与脱敏，绝不输出病历正文、提示词、模型输出、死信原始负载或任何凭据／激活码；OTLP 导出默认关闭，Prometheus `/metrics` 独立监听且主业务端口请求 `/metrics` 或 `/metrics/*` 确定返回 `404`：

| 环境变量 | 默认值 | 允许范围 / 格式 | 作用 |
| --- | --- | --- | --- |
| `CLINMESH_LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `silent` | Pino 结构化日志级别（自动关联活跃 `trace_id` / `span_id`） |
| `CLINMESH_METRICS_ENABLED` | `true` | `true` / `false` | 是否启动独立 Prometheus `/metrics` HTTP 监听器 |
| `CLINMESH_METRICS_HOST` | `127.0.0.1` | 主机名或 IP | 指标监听器绑定地址；默认仅本机可达，需院内采集时由部署方显式改为院内网地址 |
| `CLINMESH_METRICS_PORT` | `9464` | `1–65535`（**不可等于 `CLINMESH_PORT`**） | 独立 `/metrics` 监听端口 |
| `CLINMESH_OTEL_EXPORTER_OTLP_ENABLED` | `false` | `true` / `false` | 是否启用 OTLP/HTTP Trace 导出（默认关闭，零隐式外发） |
| `CLINMESH_OTEL_EXPORTER_OTLP_ENDPOINT` | 无 | HTTP/HTTPS URL | OTLP/HTTP Trace 接收端点（启用导出时配置院内采集器地址） |
| `CLINMESH_OTEL_EXPORTER_OTLP_TIMEOUT_MS` | `5000` | `100–60000` | OTLP 导出请求超时（毫秒） |
| `CLINMESH_OTEL_SERVICE_NAME` | `clinmesh-server` | `1–128` 字符 | OpenTelemetry `service.name` 资源属性 |

## 模型用量

ClinMesh“设置 → 模型用量”提供跨 Epoch 用量总览、Workspace 级开关／请求数／Token／人民币上限、后台任务配额占比上限（`backgroundSharePercent`，默认 `50`，整数 `0..100`）与默认 90 天明细保留期管理，以及只读计价说明；功能级配额（开关、优先级 `interactive`/`background`、请求／Token／人民币上限与并发上限 `concurrencyLimit`）由人类管理员经 `clinmesh admin model-usage feature-quotas get/update`（`admin.model-usage.feature-quotas.{read,update}`，列入硬黑名单禁止智能体授权）按需配置。部署维护者可通过相对 `.env` 目录的 JSON 文件配置部署级总上限与部署级 `backgroundSharePercent`（`CLINMESH_MODEL_CONTROL_PATH=.data/model-control.json`，省略 `backgroundSharePercent` 时默认 `50`）以及统一合成价表／汇率（`CLINMESH_MODEL_PRICING_PATH=.data/model-pricing.json`，单价为原币／百万 Token、最多六位小数，`model` 精确匹配请求路由），修改后重启生效：

```json
{ "enabled": true, "requests": 1000, "tokens": null, "cny": null, "automaticRetries": true, "backgroundSharePercent": 50 }
```

```json
{
  "prices": [{ "provider": "synthetic.invalid", "model": "synthetic-model", "version": "v1", "currency": "USD", "rates": { "input": 2, "output": 4, "cacheRead": 0.5, "cacheWrite": 2, "reasoning": 4 } }],
  "exchangeRates": [{ "currency": "USD", "version": "fx-v1", "cnyPerUnit": 7 }]
}
```

配置有限 Token 或非零人民币上限而上游未提供硬输出 Token 上界时，新派发会以 `MODEL_METERING_UNAVAILABLE` 失败关闭。授权与持久账本合同分别见[模型用量查询](../architecture/security-and-reliability.md#模型用量查询)和[模型调用账本](../architecture/storage.md#910-模型调用账本)。日常开发与验收默认使用合成 Provider 与临时数据库；任何真实模型验证或负载测试均须事先取得用户针对当次运行的明确许可，严格遵循[工程规则](../../AGENTS.md)。
