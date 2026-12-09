# Agent Note: `live` 单节点运行基线：静态加密与备份、智能体会话库拆分、可观测性与院内 AI 私有化

Status: proposed

## Problem

`Preview` 的 `live` 部署沿用单个 Node.js 进程加单个 operational SQLite 文件的基线（见[Node.js、SQLite 与跨端单仓基础设施](../../implemented/architecture/2026-08-23-node-sqlite-web-foundation.md)），运行在医院内网。进入真实诊疗世界前，有四项运行层面的问题需要定下来：

1. **静态加密与备份互相制约**：真实患者数据需要静态加密，也需要秒级到分钟级的恢复点。Litestream 无法读取库内加密后的数据库页，`v0.5` 起也移除了客户端 `age` 加密，两条路线不能叠加。
2. **智能体会话写入与临床写入共用一个文件**：`pi-durable` 通过独立连接写同一数据库文件。智能体的异步写入会与临床命令争抢 SQLite 单写锁；另外，SQLite 在线备份期间只要有其他连接写入源库，备份就会从头重启，智能体活跃时备份可能迟迟无法完成。
3. **缺少可观测性基线**：排障只能依赖零散日志；而遥测一旦携带病历正文或提示词，就会把临床数据带出临床库。
4. **院内 AI 与语音必须私有化**：真实诊疗世界中，模型推理、语音识别与合成都需要在院内运行，同时保留开发期使用云端服务的能力。

对标依据见[SQLite 生产运行与可观测性对标](../../../research/2026-12-06-sqlite-production-and-observability.md)与[院内 AI 与语音私有化部署对标](../../../research/2026-12-06-on-prem-ai-and-voice-deployment.md)。

### 与既有决策的关系

- 本提案第 3 节的可观测性埋点基线（OpenTelemetry JS 手工埋点、白名单低基数脱敏属性、Pino 结构化日志关联、独立 `/metrics` 回环监听与 OTLP 默认关闭可选导出）、第 4 节的服务端推理端点白名单（`CLINMESH_ON_PREM_LLM_ENDPOINTS` 与 `DeploymentPolicy`）以及真实世界空库初始化与开放启动已作为 W2 阶段落地并归档为已实现决策，详见[OpenTelemetry 全链路埋点、11 类窄端口统一遥测与独立 /metrics 监听](../../implemented/architecture/2026-12-08-opentelemetry-instrumentation-and-metrics-listener.md)、[8 项部署策略与服务端加密凭据存储](../../implemented/architecture/2026-12-08-deployment-policy-and-encrypted-credentials.md)、[真实世界空库初始化与职工一次性哈希激活](../../implemented/architecture/2026-12-08-live-world-empty-init-and-staff-activation.md)及[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](../../implemented/architecture/2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)。
- 本提案整体保持 `proposed` 状态，剩余待后续阶段交付部分包括：LUKS + Litestream 与库内加密离线交付包、`live` 下 `pi_*` 会话库物理拆分（将在实施时在 `live` 世界部分取代[`pi-durable` SQLite 独立连接隔离](../../implemented/architecture/2026-11-30-pi-durable-sqlite-isolation-and-recovery.md)中 `pi_*` 同库的条款；在对应实施 PR 合入前，该 `implemented` 决策仍为当前已交付合同）、Jaeger v2 交付打包及院内 vLLM／SGLang 与 FunASR／CosyVoice 私有化适配。

## Proposal

1. **静态加密与备份二选一**：
   - **默认路线**：操作系统卷加密（LUKS）加 Litestream 持续复制到异盘或院内对象存储，恢复点约 1–5 秒。
   - **备选路线**：医院无法提供卷加密时，改用 `better-sqlite3-multiple-ciphers` 库内加密，配合定时在线备份，恢复点 15–60 分钟。
   - `live` 使用 `synchronous=FULL`（与现行生产默认一致），并设置 `journal_size_limit` 限制 WAL 文件增长。
   - 现有的升级前备份、`backup` / `restore` 核验与 `canonicalStateHash` 校验保持不变。
2. **`live` 下智能体会话库拆分**：
   - `live` 工作区把 `pi-durable` 的 `pi_*` 表放在独立的 SQLite 文件中；`sandbox` 维持单文件。
   - `pi_*` 表已不进入 `canonicalStateHash`；智能体对临床事实的产出只以 **Clinical Changeset** 的形式落在主库，会话库不承载权威临床状态。
   - 备份与恢复同时覆盖两个文件。恢复后，若会话引用的提案或状态在主库中不存在，该会话标记为不可恢复，不做重放。
3. **可观测性基线**：
   - 使用 OpenTelemetry JS 手工埋点，覆盖 HTTP 入口、命令执行器与工作单元、窄端口、智能体运行时与签批 Saga；配合 Pino 结构化日志与仅内网可达的 `/metrics` 端点。
   - 遥测数据禁止携带临床正文、提示词与模型输出，只记录引用 ID，对应 OpenTelemetry GenAI 语义约定推荐的生产模式。属性名经一层薄常量封装，隔离语义约定的后续变动。
   - Jaeger v2 单二进制作为可选的排障组件，随离线交付包提供。
4. **院内 AI 与语音私有化**：
   - 模型经 OpenAI 兼容接口接入 vLLM 或 SGLang（二选一，按院内压测结果确定），配 Qwen3 系列。
   - 语音抽象为语音识别端口与语音合成端口，同时保留阿里云百炼与自托管（FunASR 2pass 加 CosyVoice）两套适配器。
   - 推理端点只能由服务端配置登记，按白名单防止服务端请求伪造（SSRF）；不引入额外的模型网关。
   - 外院单据的版面识别与抽取见[专病包与外院单据安全提取](./2026-12-06-hybrid-verified-disease-pack-and-distillation-pipeline.md)。

## Alternatives considered

- **Litestream 与库内加密叠加**：Litestream 无法读取加密页，两者互斥。
- **libSQL / Turso 嵌入式副本**：写入需要转发到远端主库并额外常驻 `sqld`，驱动为异步接口，与同步短事务的命令模型冲突。
- **`live` 下 `pi_*` 继续与业务表同库**：智能体写入与临床写入争抢单写锁，在线备份在智能体活跃时反复重启。
- **Langfuse 自托管**：需要 ClickHouse、PostgreSQL、Redis、对象存储与 3 个应用容器共 7 个常驻服务，与单进程单文件的部署基线不相称；研发期如需离线评测分析，可经 OTLP 对接外部实例。
- **OpenLLMetry**：默认采集提示词与模型输出，需要显式关闭；且不覆盖 `pi-durable`、签批 Saga 与自定义语音链路。
- **LiteLLM 作为模型网关**：密钥、用量与管理界面依赖 PostgreSQL，并与现有的模型用量账本重复。

## Acceptance criteria

- 部署手册写明两条加密与备份路线、各自的恢复点与切换条件；从 Litestream 副本或定时备份恢复后，`canonicalStateHash` 核验通过。
- `live` 工作区创建两个数据库文件，`sandbox` 仍为单文件；两个文件同时备份与恢复后，主库哈希一致，引用缺失状态的会话被标记为不可恢复。
- 对一条示例命令采集的追踪与日志中，属性只出现白名单字段，不含临床正文、提示词或模型输出。
- 未在服务端配置中登记的推理端点被拒绝调用；语音在百炼与自托管两套适配器之间切换时，上层调用方无需改动。

## Risks

- 两条加密路线的恢复点相差一到两个数量级，需要在部署评估阶段向医院运维明确说明。
- 两个数据库文件之间没有跨文件的原子快照，恢复后会话库可能略早于或略晚于主库，依赖“不可恢复会话”标记兜底。
- OpenTelemetry GenAI 语义约定仍处于开发状态，属性名可能变化，由常量封装层吸收。
- 院内 GPU 资源差异大，vLLM 与 SGLang 的取舍及模型规格需要逐院压测后确定。
