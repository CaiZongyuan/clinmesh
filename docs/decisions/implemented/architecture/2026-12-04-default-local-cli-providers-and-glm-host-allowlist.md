# Agent Note: 默认开启本地 CLI 智能体发现与 GLM 主机白名单

Status: implemented

## Problem

在单机与本地开发工作台场景下，开发者与临床测试人员普遍通过本机已安装的 `pi` / `claude` / `codex` CLI 运行时或智谱 GLM（`open.bigmodel.cn`）驱动内置临床助手、患者代理与 App Builder。此前 [`config.ts`](../../../../apps/server/src/config.ts) 默认将 `CLINMESH_LOCAL_CLI_PROVIDERS` 设为 `false` 并将 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 留空，导致每次启动服务均需手动追加两个环境变量：既看不到已安装的本机 Agent Runtime，又在本机 TUN／FakeIP DNS 代理将 `open.bigmodel.cn` 解析至保留网段（如 `198.18.0.0/15`）时被 BYOK SSRF 守卫直接阻断。

## Decision

部分取代 [已实施 Note：临床助手与前端运行时安全加固](2026-12-01-clinician-assistant-security-hardening.md) 中关于服务端启动配置默认值的约定，同时保持连接层 SSRF 守卫与单元测试隔离不变：

1. **服务端配置默认启用本地 CLI 发现与 `open.bigmodel.cn` 白名单**：在 [`config.ts`](../../../../apps/server/src/config.ts) 中将 `CLINMESH_LOCAL_CLI_PROVIDERS` 默认值改为 `'true'`，将 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 默认值改为 `'open.bigmodel.cn'`（导出 `defaultLlmAllowPrivateHosts`），并同步更新 [`.env.example`](../../../../.env.example)、[Agent 接入与能力边界](../../../architecture/agent-integration.md) 与 [部署手册](../../../guides/deployment.md)。
2. **保留显式收紧与覆盖能力**：设置 `CLINMESH_LOCAL_CLI_PROVIDERS=false` 仍按 fail-closed 彻底禁用本地 CLI 发现与调用；设置 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS=`（空字符串）将默认白名单清空为 `[]`，设置自定义逗号分隔列表则完全替换默认值。
3. **保持底层运行时默认隔离与全部 SSRF 红线**：[`byok-provider-resolver.ts`](../../../../apps/server/src/infrastructure/agents/byok-provider-resolver.ts) 中 `ClinMeshProviderRegistry` 构造默认仍为 `localProviders: { enabled: false }` 与空私有主机列表，避免直接调用 `createClinMeshRuntime()` 的单元测试扫描宿主机配置目录；所有未列入白名单的回环、私网、链路本地与云元数据地址及 302 跳转继续由 [`byok-ssrf-guard.ts`](../../../../apps/server/src/infrastructure/agents/byok-ssrf-guard.ts) 严格拦截。

## Alternatives considered

- **仅修改本机 `.env` 而不改 `config.ts` 默认值**：无法覆盖全新环境、干净克隆或未配置该键的 `.env`，用户重启或切换工作树后仍需重复排查与手动导出 `$env:CLINMESH_LLM_ALLOW_PRIVATE_HOSTS`。
- **将 `ClinMeshProviderRegistry` 底层默认值一并改为开启**：会导致全部直接实例化 `createClinMeshRuntime()` 的集成与单测读取宿主机 `~/.pi`、`~/.claude`、`~/.codex` 配置，破坏测试确定性与隔离性。
- **直接豁免 `198.18.0.0/15` 全网段或关闭 SSRF 守卫**：会削弱对保留地址与内网服务的防护；仅默认白名单化明确域名 `open.bigmodel.cn` 并在共享部署允许空串关闭，可在可用性与安全边界间保持最小授权。

## Consequences

- **单机开箱即用**：执行 `pnpm dev:server` 或 `pnpm dev:lan` 无需额外设置环境变量即可在设置页与模型选择器中自动识别本机 `pi` / `claude` / `codex` CLI 运行时，并直接访问 `open.bigmodel.cn`。
- **共享部署约束**：面向多用户或共享主机部署时，管理员应在 `.env` 中显式配置 `CLINMESH_LOCAL_CLI_PROVIDERS=false` 及按需设置 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS=`。
- **测试覆盖**：[`config.test.ts`](../../../../apps/server/tests/config.test.ts) 同步校验新默认值、显式关闭（`false` 与空串）及显式自定义覆盖三种路径，[`pi-durable-agents.test.ts`](../../../../apps/server/tests/pi-durable-agents.test.ts) 继续守卫关闭态 fail-closed 与 SSRF 拦截边界。
