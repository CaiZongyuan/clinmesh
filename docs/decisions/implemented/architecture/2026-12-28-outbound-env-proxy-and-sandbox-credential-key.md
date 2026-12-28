# Agent Note: 大模型与百炼云语音按 `NODE_USE_ENV_PROXY` 走安全环境代理，并统一沙箱凭据主密钥匹配

Status: implemented

## Problem

ClinMesh 在以下两类本地开发与受限网络部署场景存在可复现阻断：

1. **受限网络下公网大模型与云语音忽略环境代理**：`ByokSsrfGuard` 通过自建 Undici `Agent` 强制连接期 DNS SSRF 校验，阿里云百炼云语音（`connectDashScopeWebSocket`）直接经 `ws` 建连，两者均不读取 Node.js 标准 `NODE_USE_ENV_PROXY=1` 与 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`；而参考库同步等原生 `fetch` 链路已支持 `NODE_USE_ENV_PROXY=1`。在只能通过出口代理访问公网模型的环境中，模型连通性测试、临床助手与预问诊全部直连超时；若简单放开原生全局代理又会绕过 URL/私网/云元数据 SSRF 守卫。
2. **沙箱 `dev` 与生产直跑 `start` 切换时凭据主密钥冲突**：本地源码开发（`pnpm dev:server`）通过 `.data/development.env` 生成并持久化 `CLINMESH_CREDENTIAL_MASTER_KEY`；当开发者随后执行 `pnpm build && pnpm --filter @clinmesh/server start`（`__CLINMESH_PRODUCTION_BUILD__ === true`）且 `.env` 未显式设置主密钥时，`ServerCredentialStore` 在 `sandbox` 模式下跳过 `.data/development.env` 并自动生成新的 `.data/.dev-credential-master-key`。新密钥不仅立刻导致已有 `.data/server-credentials.enc.json` 解密报错 `CREDENTIAL_MASTER_KEY_MISMATCH`，还会因 `readServerStartupConfig` 无条件让 `.dev-credential-master-key` 优先而反过来遮蔽 `.data/development.env`，连切回 `dev` 也无法解密。

## Decision

1. **新增 L0 内核共享出口代理策略模块（`apps/server/src/kernel/outbound-proxy.ts`）**：
   - 复用标准环境变量 `NODE_USE_ENV_PROXY=1` 与 `https_proxy`/`HTTPS_PROXY`/`http_proxy`/`HTTP_PROXY`/`no_proxy`/`NO_PROXY`（合并大小写 `no_proxy` 与 `NO_PROXY`，支持精确主机、端口、`.suffix`/`*.suffix`/`*suffix`、`prefix.*`、CIDR 与 `*`）；未设或非 `'1'` 时零行为变化。
   - 仅支持 `http://` 与 `https://` 代理（拒绝 `socks5://` 等协议与非法 URL），对无效或不可达代理严格 **fail-closed**（`OutboundProxyError`：`OUTBOUND_PROXY_INVALID` / `OUTBOUND_PROXY_FAILED`，HTTP `502`），永不静默降级直连，并在日志与错误信息中脱敏代理用户名、密码与 `Basic` 凭据。
   - 统一提供 `makeGuardedDnsLookup` 与 `assertHostnameResolvesToAllowedIps` 复用 L0 位运算 IP 守卫（`ip-address-guard.ts`）。

2. **大模型 HTTP（`ByokSsrfGuard`）与百炼云语音 WebSocket（`connectDashScopeWebSocket`）接入安全代理**：
   - 仅对经 `DeploymentPolicyGuard` 与 URL 守卫放行的**公网**目标启用环境代理；命中 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS`、服务端登记的院内端点（`CLINMESH_ON_PREM_LLM_ENDPOINTS` / `CLINMESH_ON_PREM_SPEECH_ENDPOINTS`）或 `NO_PROXY` 的目标始终直连。院内只读探测（`integration-endpoint-prober.ts`）保持纯直连不变。
   - **代理前本地 DNS 公网前置校验**：任何公网目标在经 Undici `ProxyAgent` 或 HTTP `CONNECT` 隧道发往代理前，先在本机校验解析结果全部为公网 IP（拦截回环、私网、链路本地、云元数据及 `198.18.0.0/15` 保留/Fake-IP 段）；`ByokSsrfGuard` 维持 `redirect: 'manual'` 逐跳复查与跨源剥离认证头。
   - `connectDashScopeWebSocket` 通过经认证的 HTTP/HTTPS `CONNECT` 隧道承载 `wss://` 握手（透传 `Authorization: Bearer` 与 `X-DashScope-WorkSpace`，隧道建连成功后清除连接超时避免误断长连接，支持 `AbortSignal` 与连接失败清理）。

3. **统一 `sandbox` 凭据主密钥按密文版本匹配（`live` 零改动）**：
   - 在 `ServerCredentialStore` 与 `readServerStartupConfig` 共用 `resolveSandboxMasterKeySelection`：仅在 `worldMode === 'sandbox'` 且未显式传入 `CLINMESH_CREDENTIAL_MASTER_KEY` 时，按 `.data/server-credentials.enc.json` 的 `activeKeyVersion`（及条目 `keyVersion`）同时匹配 `.data/development.env` 中的主密钥（只读经 schema 校验的该字段，不加载认证/演示口令）与旧版 `.data/.dev-credential-master-key`。
   - 若既有凭据文件与所有候选密钥均不匹配，则 fail-closed 报错 `CREDENTIAL_MASTER_KEY_MISMATCH` 且**拒绝**生成新的 `.dev-credential-master-key` 污染目录（`readServerStartupConfig` 亦不再注入不匹配的开发主密钥覆盖 `activeKeyVersion`）；仅在全新的空沙箱目录且无候选密钥时自动生成 `0600` 的 `.dev-credential-master-key`。`worldMode === 'live'` 保持完全忽略两份本地文件，缺显式主密钥时确定拒绝启动（`CREDENTIAL_MASTER_KEY_REQUIRED`）。

部分取代关系：本决策部分更新[8 项部署策略、服务端加密凭据存储与能力矩阵扩展](2026-12-08-deployment-policy-and-encrypted-credentials.md#decision)与[本机开发启动配置与离线资料准备](../process/2026-12-09-development-bootstrap.md#decision)中关于 `sandbox` 缺失显式 `CLINMESH_CREDENTIAL_MASTER_KEY` 时回退与覆盖 `.data/.dev-credential-master-key` 的条款，两份原决策中的其余加密、轮换、开发自举与 `live` 隔离条款继续有效。

## Alternatives considered

- **直接启用 Node.js 全局 `EnvHttpProxyAgent` 或移除 `ByokSsrfGuard` 自定义 dispatcher**：会绕过私有地址、云元数据、DNS 重绑定与重定向跨源剥离守卫，导致未受控 SSRF；且 `ws` 不受全局 Undici dispatcher 控制，百炼语音仍无法连通。
- **新增 ClinMesh 专用代理环境变量（如 `CLINMESH_OUTBOUND_PROXY`）并支持 `socks5://`**：与本仓参考库／影像下载既有的 `NODE_USE_ENV_PROXY=1` 约定割裂，增加部署运维心智负担；引入额外 SOCKS 客户端依赖也会扩大攻击面与维护面。
- **在代理模式下跳过本地 DNS 校验，完全交由代理侧防 SSRF**：若运维人员仅部署通用企业正向代理而未配内网黑名单，公网域名指向内网/云元数据 IP 的 DNS 重绑定请求会被转发进代理所在内网；保留本地公网 DNS 前置校验可提前拦截此类越权，同时在部署文档中明确 Fake-IP（`198.18.0.0/15`）约束与代理侧出口 ACL 边界。
- **在 `start` 模式下自动加载整份 `.data/development.env`**：会意外把开发态认证密钥与 `CLINMESH_DEMO_PASSWORD` 静默带入生产构建直跑路径，破坏生产构建要求显式配置的安全前提；因此 `start` 仅在 `sandbox` 下为 `ServerCredentialStore` 单点读取主密钥并按 `activeKeyVersion` 匹配。

## Consequences

- 在需要通过企业/本机 HTTP(S) 代理访问公网模型的环境中，只需以标准 `NODE_USE_ENV_PROXY=1` 配合 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 启动服务，即可同时打通大模型对话、预问诊、视觉识别、连通性测试与百炼云语音，而不影响未开启代理的默认部署或任何院内直连端点。
- 代理侧仍承担代理宿主自身网络的出口 ACL 责任（本机 DNS 前置校验仅防护基于本机解析的明显内网/云元数据映射，无法替代代理服务器端的最终目的 IP 限制）；在开启 Clash/TUN Fake-IP（`198.18.0.0/15`）的本机环境中，须为大模型与百炼域名关闭 Fake-IP 或让本机解析真实公网 IP。
- 开发者在 `sandbox` 下自由切换 `pnpm dev:server` 与 `pnpm build && pnpm --filter @clinmesh/server start` 时，已保存的 BYOK/语音加密凭据保持互通，不会再静默产生冲突的 `.dev-credential-master-key`；如存在历史误生成的残留冲突文件，启动会自动识别并选用与密文匹配的 `.data/development.env` 主密钥。
