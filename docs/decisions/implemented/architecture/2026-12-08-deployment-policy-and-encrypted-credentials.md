# Agent Note: 8 项部署策略、服务端加密凭据存储与能力矩阵扩展

Status: implemented

## Problem

在 v2 运行装配配置与全模块自装配架构落地之后，面向真实医院单机部署仍存在三项安全与治理缺口：

1. **外发与高敏感凭据路径缺少统一的运行时部署策略开关**：调用院外大模型、云语音与浏览器内置语音识别、远端分发推拉、本机文件导出、插件写出业务库、自带模型密钥（BYOK）、读取本机 CLI 凭证与签发外部智能体授权此前分散在环境变量或零散开关中，缺少按 `worldMode` 分层的默认策略、管理员高危审计修改入口及统一的确定性拦截错误码。
2. **模型与语音 BYOK 密钥留存在浏览器存储中**：前端此前将个人模型与百炼语音 API Key 写入 `localStorage` 并随请求头透传，不符合院内合规边界，也缺少独立于 SQLite 与装配文件的服务端加密凭据存储和无损主密钥轮换能力。
3. **只读能力矩阵仅暴露 11 个业务端口**：前端工作台与管理设置页无法通过单一最小只读接口获知可选插件启用态、8 项部署策略生效态、端口同步状态预留字段及启动签名状态。

## Decision

落地 8 项部署策略、服务端加密凭据存储与扩展只读能力矩阵：

1. **8 项 `deploymentPolicy` 契约、世界默认值与受控操作目录**：
   - 在 [runtime-assembly.ts](../../../../packages/contracts/src/runtime-assembly.ts) 保持 `schemaVersion: 2`，为 v2 装配配置增加可选 `deploymentPolicy` 字段（含 8 项策略与 `localFileExportAllowedRoles` 角色例外白名单）；缺失时按 `resolveDeploymentPolicy()` 自动套用世界默认值：`live` 全部关闭，`sandbox` 全部开启且 `localCliCredentials` 仅在服务端开发模式默认开启。
   - 在 [his-operations-runtime.ts](../../../../packages/contracts/src/his-operations-runtime.ts) 注册 `admin.deployment-policy.read`（`GET /api/his/v1/admin/deployment-policy`，`query/read`）与 `admin.deployment-policy.update`（`PUT /api/his/v1/admin/deployment-policy`，`command/high-risk-write`，`identities: ['human']`，`roles: ['administrator']`，`idempotency: 'required'`），写入经 `CommandExecutor` 留存 `AuditEvent` 并持久化到 `.data/runtime-assembly.json`；`PUT /api/assembly/v1/profile` 保存模块装配时保留已保存的 `deploymentPolicy`。
   - 同步更新 [clinmesh-administrator/SKILL.md](../../../../apps/cli/skills/clinmesh-administrator/SKILL.md)。
2. **L0 内核 `DeploymentPolicyService` 复用守卫与外发拦截**：
   - 新增 [deployment-policy.ts](../../../../apps/server/src/kernel/deployment-policy.ts)，通过 `ModuleKernelServices.deploymentPolicy` 与 `DEPLOYMENT_POLICY_PORT` 向 L1–L4 及可选插件提供统一守卫接口（`isAllowed`、`assertAllowed`、`isLlmEndpointAllowed`、`assertLlmEndpointAllowed`、`toCapabilityMatrixItems`），拦截时统一抛出 `DeploymentPolicyError`（HTTP `403`，`code: 'DEPLOYMENT_POLICY_DISABLED'`）。
   - 全部 8 项部署策略外发调用点均已接入守卫：院外大模型（保留 `ByokSsrfGuard` 地址白名单并放行 `CLINMESH_ON_PREM_LLM_ENDPOINTS` 登记的院内端点）、云语音与浏览器语音识别（服务端 TTS/STT 与前端 `SpeechRecognition`/`speechSynthesis` 同步阻断）、远端分发推送与拉取（`remote-distribution` 插件推拉接口与前端设置页）、本机文件导出（会话、产物、协作画布打开/缩略图/导出工具与临床科研 CSV 导出，均支持 `localFileExportAllowedRoles` 按角色例外）、插件写出业务库（`collaboration-canvas` 插件写库调用点及 `PUT /api/assembly/v1/profile` 开启前置校验）、BYOK 凭据录入与回合、读取本机 CLI 凭证、签发外部智能体授权；`ModuleHost.boot` 在正常启动与安全模式回滚中均完整保留 `deploymentPolicy`。
3. **服务端独立加密凭据存储与主密钥轮换**：
   - 新增 [credential-store.ts](../../../../apps/server/src/kernel/credential-store.ts) 与 [credentials-cli.ts](../../../../apps/server/src/credentials-cli.ts)（`pnpm credentials:reencrypt`），以 AES-256-GCM + HKDF-SHA256 加密存储个人模型/语音密钥至 `.data/server-credentials.enc.json`（与 SQLite、`runtime-assembly.json` 物理分离，原子写盘 `0600`）。
   - `sandbox` 缺失 `CLINMESH_CREDENTIAL_MASTER_KEY` 时自动生成 `.data/.dev-credential-master-key`（`0600`）；`live` 缺失主密钥时在需要解密的模块 `start()` 阶段以 `CREDENTIAL_MASTER_KEY_REQUIRED` 拒绝启动。轮换主密钥通过 `CLINMESH_CREDENTIAL_MASTER_KEY` + `CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS` 按条目 `keyVersion` 兼容旧密文、用新密钥写新密文，并由 `reencrypt` 命令完成全量重加密；密钥不匹配抛出 `CREDENTIAL_MASTER_KEY_MISMATCH` 且不删改原文件，响应/日志/报错零明文泄露。
   - 本地源码开发的默认主密钥落盘位置由[本机开发启动配置与离线资料准备](../process/2026-12-09-development-bootstrap.md#decision)更新为 `.data/development.env`；`sandbox` 下 `dev` 与 `start` 切换时按密文 `activeKeyVersion` 统一匹配 `.data/development.env` 与 `.data/.dev-credential-master-key` 并在零匹配时 fail-closed 不生成新密钥文件的规则，由[大模型与百炼云语音安全环境代理与沙箱凭据主密钥匹配](2026-12-28-outbound-env-proxy-and-sandbox-credential-key.md#decision)部分更新。
   - 前端 [llm-settings-storage.ts](../../../../apps/web/src/shell/llm-settings-storage.ts)、[voice-settings-storage.ts](../../../../apps/web/src/features/voice/voice-settings-storage.ts) 与 [runtime-capabilities.ts](../../../../apps/web/src/shell/runtime-capabilities.ts) 移除浏览器密钥持久化，启动升级时自动清除 `localStorage`/`sessionStorage` 历史密钥，设置页直接提交至 `/api/settings/v1/credentials/*`。
4. **能力矩阵扩展与管理设置页**：
   - `GET /api/assembly/v1/capabilities` 与 `GET /api/assembly/v1/profile` 扩展返回 `items`（含可选 `syncStatus: 'ok' | 'interrupted'`，由[内核入站可靠性管线](2026-12-08-kernel-inbound-reliability-and-background-principal.md)实时接线）、`plugins`（动态读取 `CLINMESH_MODULE_CATALOG` 中 `tier: 'optional'` 模块，零硬编码）、`deploymentPolicy`（8 项当前角色生效态）与 `launchSignature`（`'disabled' | 'asymmetric' | 'hmac-degraded'`，由[诊间拉起非对称验签、防重放与按岗位分流](2026-12-08-clinician-sso-launch-and-asymmetric-ticket-verification.md)实时接线 `identity.getLaunchSignatureMode()`），不暴露密钥或内部配置细节。
   - 管理员设置页 [modules-and-packs-settings-page.tsx](../../../../apps/web/src/features/data-governance/modules-and-packs-settings-page.tsx) 呈现 8 项部署策略高危审计保存区与只读能力矩阵。

5. **服务端端点的来源约束**：[部署策略守卫](../../../../apps/server/src/kernel/deployment-policy.ts)集中持有推理、单据识别与语音的登记。适配器可按类别和编号取值，源和路径段前缀断言将院内授权绑定到具体服务。地址相同也无法改变其来源，因此在客户端输入和历史凭据进入执行路径时检查世界模式，并让客户端推理连接使用独立的 DNS 守卫。这样管理员重新启用自带密钥时仍由服务端选择 `live` 的目标，服务端的私网白名单也不会扩展客户端的访问范围。

部分取代关系：部分更新[Open Artifact 集成](2026-11-30-open-artifact-harness-integration.md)、[模块化单体与包加载架构](2026-12-01-modular-monolith-boundaries-and-package-loading.md)、[统一数据底座与黄金病例治理](2026-12-01-data-foundation-and-golden-case-governance.md)、[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)与[Profile v2 与世界锁](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)中的外发策略与能力矩阵条款，衔接[全量模块自装配](2026-12-08-full-module-self-assembly-and-slice-runtime.md)与[可选插件迁出](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)，落实[可组合纵向切片](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)与[live 单节点运行基线](../../proposed/architecture/2026-12-06-live-single-node-operations-and-on-prem-ai.md)的部署策略、推理白名单与加密凭据条款。

## Alternatives considered

- **在 `data-governance` 模块内实现部署策略与凭据服务并暴露端口给其他模块**：`identity` 与 `hospital-catalog` 同属 L1 层且 `data-governance` 依赖 `identity`，会形成跨模块环依赖；下沉至 L0 内核原语并由 `ModuleHost` 统一注入 `DEPLOYMENT_POLICY_PORT` 与 `SERVER_CREDENTIAL_STORE_PORT`，保持 DAG 单向且零循环依赖。
- **将个人模型/语音密钥存入 SQLite 加密列或 `runtime-assembly.json`**：会把密钥与业务备份或模块装配配置耦合，增加备份泄漏与恢复冲突风险；独立密文文件物理隔离凭据并支持离线 `reencrypt` 轮换。

## Consequences

- 历史 v2 `runtime-assembly.json` 无需升级版本号即可无缝读取默认部署策略；管理员修改策略走高危审计命令且即时生效。
- 浏览器不再持久化任何模型/语音 API Key，旧版本升级后残留密钥自动清理；`live` 环境缺少主密钥时安全拒绝启动需解密能力。
- 协作画布写库与导出、远端分发推送与拉取及临床科研 CSV 导出均复用同一 `DEPLOYMENT_POLICY_PORT` 与能力矩阵守卫，在策略关闭时统一返回 `403 DEPLOYMENT_POLICY_DISABLED` 并在界面提示“已被部署策略关闭”。
