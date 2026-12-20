# 部署指南

本指南从 clone 开始，按顺序完成本地部署：基础运行、参考目录与指南同步、AI 模型与语音配置、启动验证，以及影像／病理素材、生产直跑与局域网访问。只想快速体验演示工作台的读者完成步骤 1、2、5 即可登录合成账号。产品定位见仓库根 [README](../../README.md)，单实例运行边界见[系统架构](../architecture/system.md#部署拓扑与单实例约束)。

## 0. 前置条件

| 目标 | 需要的工具 |
| --- | --- |
| 基础运行（步骤 1–3、5） | Node.js `>=24.9.0`（`.npmrc` 开启 `engine-strict=true`，版本不符将直接中止安装；可通过 `pnpm runtime set node 24 -g`、`nvm` 或 `fnm` 切换）、pnpm `11.17.0`（可由 corepack 按 `packageManager` 自动切换）、Git；原生依赖 `better-sqlite3` 在缺少预编译产物时需本机 C++ 编译工具链（Linux `python3`/`make`/`g++` 或 macOS Xcode CLT）；首次启动需联网访问 cn-health Registry 与 GitHub Release（下载约 300–400 MB 离线资料，经代理访问公网时加 `NODE_USE_ENV_PROXY=1`） |
| 内置临床助手与自由问诊（步骤 4） | 同上，加 OpenAI-compatible / Anthropic / Gemini API key，或本机已配置的 `pi` / `claude` / `codex` CLI 模型源（固定 PCI 与专病病例包无需外部模型即可跑通完整门诊与住院闭环） |
| 实时语音转写与患者朗读（步骤 4） | 可选阿里云百炼 `BAILIAN_TOKEN`（兼容 `DASHSCOPE_API_KEY`；未配置时自动降级为浏览器 Web Speech API） |

## 1. 获取代码与安装依赖

```sh
git clone <repository-url> clinmesh
cd clinmesh
pnpm install
```

依赖版本与允许执行的构建脚本均由 `pnpm-lock.yaml` 和根配置固定。

## 2. 创建环境文件

```sh
cp .env.example .env
```

已有 `.env` 时不要覆盖。Server 与数据库 CLI 自动读取当前仓库或 git worktree 根目录的 `.env`，显式 shell 环境变量优先级更高。`.env.example` 已包含 `CLINMESH_AUTH_SECRET`（至少 32 字符）、`CLINMESH_CURSOR_SECRET`（至少 32 字符）、`CLINMESH_DATABASE_PATH`（必须为文件型 SQLite 路径，禁止 `:memory:`）、`CLINMESH_REFERENCE_DATABASE_PATH` 和 `CLINMESH_DEMO_PASSWORD`（至少 12 字符）；默认 Server 监听 `127.0.0.1:51868`，Web 热更新入口监听 `127.0.0.1:51888`。

## 3. 参考目录、DRG 与指南同步

`pnpm dev:server` 与 `pnpm dev:lan` 首次启动会自动按 `data/manifests/reference-data.lock.json` 同步 ICD-10 诊断、药品和 `laboratory-cn` 数据集到独立的 `.data/clinmesh-reference.sqlite`，并自动启用本院检验服务快照（总计需下载约 300–400 MB 参考目录、DRG 离线包与指南快照，耗时约数分钟；通过代理访问公网时在命令前设置 `NODE_USE_ENV_PROXY=1`）；Server 运行期以 `readonly: true` 只读挂载该库、不联网调用 `cn-health`，默认在启动期执行 `CLINMESH_REFERENCE_VERIFY_MODE=metadata` 轻量校验（核验迁移版本/校验和、离线清单登记哈希与发布元数据）。需要启动期强制复核全库 `PRAGMA integrity_check`、`foreign_key_check` 与全量流式 `contentHash` 时，可在 `.env` 或命令行设置 `CLINMESH_REFERENCE_VERIFY_MODE=full`，维护者也可随时显式执行只读核对（如当前 `laboratory-cn@2026-09-01.r1` 应报告 `laboratory_test=84`、`laboratory_reference=96`、`laboratory_panel=15`、`laboratory_panel_member=88`）或正式同步：

```sh
pnpm reference:sync -- --check
pnpm reference:sync
```

绕过准备入口直接启动 Server 且参考库缺少当前 Release 时，进程以 `REFERENCE_RELEASE_NOT_FOUND` 失败关闭；仅显式移除 `CLINMESH_REFERENCE_DATABASE_PATH` 时才回退内置最小合成 fixture（诊断与检验为空，仅含 3 条合成药品）。

### 离线 DRG 资料核对

启动准备与 `pnpm reference:sync` 会按[离线清单](../../data/manifests/drg-offline.lock.json)和[分发锁](../../data/manifests/drg-distribution.lock.json)自动下载并核验五目录 r3 与 OpenDRG 固定精简包，默认安装于 `.data/drg-reference/`（物理表示、无损读取与维护制包命令见[DRG 离线资料储存合同](../architecture/drg-reference-storage.md)）。准备前始终跨分页校验参考库内全部现存登记的格式与内容哈希；当已存在与当前离线锁完全匹配的不可变登记时，常规重复启动通过物理索引、锁定逻辑覆盖与全部物理对象流式 SHA-256 校验离线复用，缺失或损坏时在临时目录经全量逻辑核验通过后才原子替换；用途固定为离线核对（`runtimeEnabled=false`），管理员会话可通过 `GET /api/sim/v1/reference-data/offline-inventories` 分页回读摘要（审计边界见[参考数据策略](../architecture/fhir-and-commands.md#54-中国术语与参考数据策略)）。维护者全量核对、强制复核与单独修复命令如下：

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

默认用途策略下固定包可检索全文为 `0`。内部测试环境可在 `.env` 显式设置 `CLINMESH_GUIDELINE_DEPLOYMENT_POLICY=internal-testing` 并重启 Server 启用锁定包中正文核验通过的可靠段落；`default` 策略下核实非商业科研用途后设置 `CLINMESH_GUIDELINE_NON_COMMERCIAL_USE=true` 仅启用 WHO 非商业许可段落。维护者对本地原始冠心病 PDF（按 `<sha256>.pdf` 放入目录并匹配 `data/manifests/local-guideline-sources.json`）做内部验证时，运行 `pnpm guidelines:local-sync -- --source-dir <原件目录> --database <指南库路径>` 并设置独立的 `CLINMESH_GUIDELINE_LOCAL_EVALUATION=true`。

<a id="4-配置-ai-provider患者档案必需"></a>

## 4. 配置 AI 模型与语音交互（可选）

固定 PCI 病例与五例心肾专病 `Authored Case Pack`（Web“模拟数据 → PCI 演示准备”或 `clinmesh admin authored-case-pack prepare`）内置版本化模板 `clinmesh-authored-template` 与分阶段 `Case Truth`，无需配置外部 AI 模型即可跑通完整门诊与住院流程。

### AI 模型（内置临床助手与虚拟患者问诊）

- **前端直配、本地模型白名单与本地 CLI 发现**：登录后在“设置 → 模型与服务商”选择 `openai-compatible`、`anthropic`、`gemini`、`mock` 或本机已安装的 `pi` / `claude` / `codex` CLI 模型源，并直接点击测试连通性；个人 API Key 保存在浏览器本地并通过请求头转发。预问诊绑定由服务端加密保存，不写入数据库或日志。内置 SSRF 护栏默认拦截 `localhost`、`127.0.0.1`、私有内网 IP 及明文 `http://`（触发 `LLM_SSRF_BLOCKED`）；若需对接本机 Ollama / vLLM 或局域网模型网关，须在 `.env` 显式配置白名单（逗号分隔的 `host`、`host:port`、`*.domain` 或 IPv4/IPv6 CIDR，如 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS=localhost:11434,10.0.0.0/8`）并重启 Server。宿主机本地 CLI 发现默认关闭（`CLINMESH_LOCAL_CLI_PROVIDERS=false`），在 `.env` 显式配置 `CLINMESH_LOCAL_CLI_PROVIDERS=true` 后即向当前实例的全部已登录岗位（门诊医生、住院医生、患者自由问诊与管理员）开放，凭证仅留在服务端回合内存中。
- **服务端默认配置（`.env`）**：在 `.env` 配置 OpenAI 兼容端点作为默认后端模型源（`baseURL` 须填包含 `/v1` 的实际 API 根路径；`CLINMESH_AI_BASE_URL`、`CLINMESH_AI_API_KEY`、`CLINMESH_AI_BRIEF_MODEL` 与 `CLINMESH_AI_INVESTIGATION_MODEL` **四项必须同时配置**，缺项或仅填 `CLINMESH_AI_CONSULTATION_MODEL` / `CLINMESH_AI_PREVISIT_MODEL` 会导致启动校验失败；单次生成默认超时 60 秒，`CLINMESH_AI_TIMEOUT_MS` 可在 `100`–`600000` 间覆盖）：

```dotenv
CLINMESH_AI_BASE_URL=https://provider.example/v1
CLINMESH_AI_API_KEY=replace-with-local-key
CLINMESH_AI_BRIEF_MODEL=provider/brief-model
CLINMESH_AI_INVESTIGATION_MODEL=provider/investigation-model
CLINMESH_AI_CONSULTATION_MODEL=provider/consultation-model
CLINMESH_AI_PREVISIT_MODEL=provider/previsit-model
```

缺少 consultation 模型时服务仍正常启动，仅自由问诊返回 `CONSULTATION_REPLY_UNAVAILABLE` 并保留医生提问供恢复后重试。

### 工作台模型网络代理

工作台自带密钥的模型请求默认直连。若服务器需要经过受信网络代理，在启动进程环境配置 `HTTPS_PROXY`，并在 `.env` 将 `CLINMESH_LLM_PROXY_HOSTS` 设为逗号分隔的完整公开域名，重启服务。仅 HTTPS 443 的精确匹配目标可使用该代理，遵循 `NO_PROXY`。私有主机白名单仍走原有直连校验。代理仅负责网络传输，工作台的模型、服务商和凭据保持不变。

### 预问诊图片识别

默认关闭。设置 `CLINMESH_PREVISIT_VISION_PATH=.data/previsit-vision.json`，在该文件写入以下配置并重启 Server。无需逐图登记。使用旧版 `images` 清单的部署应在升级前替换该配置。关闭时设为 `{"enabled":false}` 或移除环境变量并重启。

```json
{
  "enabled": true
}
```

启用前按[数据边界](../DATA.md#预问诊图片识别)确认模型服务可处理合成或已脱敏的报告和药盒图片。预问诊对话与图片识别共用同一个模型。工作台请选支持图文输入与流式回复的模型（BYOK 或本地 CLI）。图片配置仅控制启用状态，旧配置的 `model` 字段不再生效。配置 `CLINMESH_PREVISIT_WORKBENCH_ONLY=true` 时只使用工作台选择，缺少绑定时对话转入规则问诊且不发送图片。未开启此选项且未绑定工作台模型时，两者依次采用 `CLINMESH_AI_PREVISIT_MODEL`、`CLINMESH_AI_CONSULTATION_MODEL`、`CLINMESH_AI_INVESTIGATION_MODEL`、`CLINMESH_AI_BRIEF_MODEL` 中首个可用的配置。Mock 模式不外发，模型不支持图片时不切换到其他服务。

服务端自动恢复工作区模型和未过期的签发绑定，无需重新打开工作台。首次升级时，原有内存配置无法从历史日志恢复。同账号同工作区保存过的模型可在工作台登录或窗口重新获得焦点时同步。若旧配置没有账号归属，在模型设置页点击一次「保存配置」。主动切换模型或清空配置后，该工作区的历史签发绑定和旧标签页不能覆盖新选择。

保留业务数据库所在的持久目录及稳定的 `CLINMESH_AUTH_SECRET`。同目录的 `<数据库文件名>.previsit-models.enc` 与 `<数据库文件名>.previsit-voice.enc` 分别用于存放预问诊模型和百炼语音加密配置，密钥派生绑定数据库绝对路径和认证密钥。服务端默认凭据及宿主机 CLI 凭据从当前环境读取。更换认证密钥或迁移数据库路径前，在停服时将旧加密文件移到受控备份位置，启动后重新同步。文件损坏或密钥不匹配时禁止读取旧绑定。

上传入口提供外院报告、化验单、PDF 和药盒照片。选择图片后，输入区会标记「AI 识别」或「仅医生查看」。患者可以只发附件，也可同时输入说明。点「发送」或在输入框按回车，系统将当次标记为「AI 识别」的图片逐张交给视觉模型。重新识别会再次发送该图，无需另行确认。预览只供查看。摘录会随本轮问诊交给对话模型。展开报告卡片可查看文字小结与重点项，可切换全部结果、展开明细和核对原图。药盒保留名称与规格摘录。PDF 仅供医生查看。上传前需遮挡姓名、病历号、条码及含身份信息的水印，图片重编码不能自动遮挡这些内容。

### 语音识别与合成（阿里云百炼）

门诊问诊与临床助手输入框内置语音听写（Paraformer realtime v2 16 kHz）与患者语音朗读（Sambert 10 款精选音色），在 `.env` 或前端“设置 → 模型与服务商 → 语音交互”配置百炼密钥即可启用（服务端也兼容阿里云常用变量名 `DASHSCOPE_API_KEY`）：

```dotenv
BAILIAN_TOKEN=replace-with-bailian-api-key
BAILIAN_WORKSPACE=
BAILIAN_TTS_VOICE=sambert-zhida-v1
# 可选：指向本机共享 .env 文件路径以复用 BAILIAN_TOKEN
# CLINMESH_VOICE_ENV_FILE=
```

未配置 `BAILIAN_TOKEN` 时，ClinMesh 自动降级为浏览器原生 Web Speech API（语音识别与朗读），不影响临床业务启动。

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
pnpm dev:server
```

`pnpm dev:server` 通过 Turbo 缓存按需构建 Web（构建输入一致时与 `pnpm build` / `pnpm check` 共享缓存）、迁移 operational SQLite、准备参考与指南资料、seed 演示工作区与账号并监听 `http://127.0.0.1:51868/`。不同开发与运行入口的端口及依赖关系如下：

| 场景 | 命令 | 默认入口 | 说明与端口关系 |
| --- | --- | --- | --- |
| 快速体验 / 后端开发 | `pnpm dev:server` | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建 Web、并行准备并加密核验参考／DRG／指南资料后以 `tsx watch` 启动 Hono 后端（直接托管 Web 静态资源），单终端即可完整使用（前端改动不会热更新） |
| 后端日常快速热启动 | `pnpm dev:server:fast` | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建 Web、仅执行数据库迁移检查（`db:prepare --migrations-only`）并以 `tsx watch` 启动后端，适合离线参考／DRG／指南资料已就绪后的日常开发重启 |
| 前后端联调（前端热更新） | 终端 1 `pnpm dev:server`，终端 2 `pnpm dev:web` | `http://127.0.0.1:51888/` | `dev:web` 仅运行 Vite HMR 并将 `/api` 与 `/fhir` 代理至 `127.0.0.1:51868`，不能脱离 `dev:server` 独立运行；联调前端时统一访问 `51888`（`51868` 仍保留静态构建入口） |
| 二次快速重启后端（无 watch） | `pnpm --filter @clinmesh/server dev:prepared` | `http://127.0.0.1:51868/` | 通过 Turbo 缓存按需构建前端、仅执行数据库迁移并无 watch 启动后端（跳过参考库与指南同步核对），供 `dev:lan` 或无需热重载的受控重启复用 |
| 局域网体验 | `pnpm dev:lan` | `http://<局域网IP>:51888/` | 单终端一体化拉起后端（`dev:prepared`）与 Vite（`0.0.0.0:51888`），勿与 `pnpm dev:server` 同时运行以免端口冲突 |

启动后可执行 `curl http://127.0.0.1:51868/api/health` 核验返回 `{"service":"clinmesh-server","status":"ok","fhirVersion":"5.0.0"}`（FHIR 元数据位于 `/fhir/R5/metadata`，需登录后访问）。全部合成岗位账号共用 `.env` 中的 `CLINMESH_DEMO_PASSWORD`（默认 `ClinMesh-demo-password-2026!`）：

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

全新数据库初始不包含待诊患者，推荐首次体验按以下顺序上手：先以 `admin@demo.clinmesh.local` 登录并进入“模拟数据”一键准备固定 PCI 病例或心肾专病病例包（无需外部 AI 模型即可走通完整闭环）；再切换门诊医生等岗位（可搜索 ICD-10 目录即表示参考库生效）；如需体验内置临床助手或语音问诊，在页面“设置 → 模型与服务商”选择 `mock` 或配置 BYOK 密钥与语音交互。住院跨科室交接与药耗目录准备分别见[住院与手术流程](../architecture/inpatient-workflows.md)、[处方、医嘱与药事](../architecture/orders-and-pharmacy.md)及[住院 CLI Skill](../../apps/cli/skills/clinmesh-inpatient/SKILL.md)。

<a id="6-synthea-患者生成"></a>

## 6. 病例准备与可选运行方式

### 专病病例包与固定 PCI 准备

管理端“模拟数据 → PCI 演示准备”与 `clinmesh admin authored-case-pack prepare` 提供零模型依赖的固定 PCI 病例与五例心肾专病 `Authored Case Pack` 准备，覆盖门诊、住院、手术与出院随访完整闭环（详见 [PCI 黄金病例演示](pci-demo.md)与[仿真、病例与素材](../architecture/simulation.md#103-场景定义)）。

### Preview 多科室专病演示模式

如需以“医院多科室选科 + 5 个开箱即用演示剧本 + 右侧专病感知伴随助手 + 管理层《专病管理与上线准入》”模式进行本地演示，可在启动 Server 时显式开启 `CLINMESH_PREVIEW_MODE=true`（默认自动加载 `data/hospital-packs/cn-renhe-preview/`，也可通过 `CLINMESH_HOSPITAL_PACK` 指定医院包）：

```sh
CLINMESH_PREVIEW_MODE=true pnpm dev:server:fast
```

Windows PowerShell：

```powershell
$env:CLINMESH_PREVIEW_MODE='true'; pnpm dev:server:fast
```

- **演示账号**：`linhai@demo.clinmesh.local`（林海 主任医师，密码同 `.env` 的 `CLINMESH_DEMO_PASSWORD`），拥有心血管内科门诊、内分泌科门诊、心内一病区与医务科/信息科专病管理 4 个执业身份；登录后进入“选择本次登录科室”门户，工作台内可通过顶栏科室胶囊或左侧应用轨切换科室。
- **预置剧本与重置**：首次启动空 Epoch 自动通过真实命令灌入陈志远（急性胸痛门诊）、王淑芬（糖尿病合并 CKD 4 期肾功红线门诊）、周明远（早发冠心病伴高 LDL-C 线索门诊）、周秀兰（心内一病区临界病变 `FFR = 0.86` 待同台 PCI 决策）与孙建华（全科医学科现场建档的耳聋耳鸣病人，停在待分诊，供挂号员签发预问诊码；由通用门诊医生 `doctor@demo.clinmesh.local` 接诊）；演示后可点击顶栏“重置演示”一键开启新 Epoch 并恢复初始状态。
- **管理层准入展示**：在选科门户底部或左侧应用轨进入“专病管理”（`/governance/disease-packs`），可演练三层安全底线预检、上线准入考场（含模拟注入失效指南）、锁定指南内存态可逆模拟撤回与脱敏操作留痕；所有演练均不修改不可变的 `.data/clinmesh-guidelines.sqlite`。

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
pnpm --filter @clinmesh/server start
```

Server `start` 只校验 schema 版本而不隐式执行迁移，可用 `CLINMESH_HOST`、`CLINMESH_PORT`、`CLINMESH_WEB_ROOT` 与 `CLINMESH_PATIENT_ROOT`（默认指向 `apps/patient-h5/dist`，挂载于 `/p/*`）覆盖监听与静态资源目录；若需让二维码预问诊生成可供手机真机直扫的局域网或公网域名地址，可配置 `CLINMESH_PATIENT_PUBLIC_ORIGIN`（或 `CLINMESH_PUBLIC_ORIGIN`，在 `pnpm dev:lan` 下会自动优先复用可信局域网 Origin）。升级前须使用在线备份 API 保存快照，恢复旧备份时必须停止旧库进程并传入最新权威库合并按日门诊号高水位（恢复同时吊销旧库活跃的患者通道会话，细则见[数据库运维](../architecture/storage.md#database-operations)）：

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

配置有限 Token 或非零人民币上限而上游未提供硬输出 Token 上界时，新派发会以 `MODEL_METERING_UNAVAILABLE` 失败关闭。授权与持久账本合同分别见[模型用量查询](../architecture/security-and-reliability.md#模型用量查询)和[模型调用账本](../architecture/storage.md#910-模型调用账本)。日常开发与验收默认使用合成 Provider 与临时数据库；任何真实模型验证或负载测试均须事先取得用户针对当次运行的明确许可，严格遵循[工程规则](../../AGENTS.md)。
