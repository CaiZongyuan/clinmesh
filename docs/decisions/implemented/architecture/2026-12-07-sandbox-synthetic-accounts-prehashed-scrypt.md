# Agent Note: Sandbox 合成账号冷建库采用真实 scrypt 预哈希单事务种子

Status: implemented

## Problem

在[CI 五组扩容分片、持久化缓存与服务端测试模板快照隔离](../testing/2026-12-03-ci-sharding-caching-and-server-test-snapshot.md)将合成账号注册并行化之后，每次使用默认演示口令执行 `sandbox` 冷建库启动时，`IdentityService.seedSyntheticAccounts` 仍须经由 Better Auth `/api/auth/sign-up/email` 实时执行 10 次标准 `scrypt` 密钥派生（`N=16384, r=16, p=1, dkLen=64`）并逐条落盘。在无模板快照介入的真实本地开发冷启动、认证安全验证与首次运行路径下，仅 10 个合成账号初始化便消耗大量冷启动 CPU 时间，同时默认演示口令此前仅写在环境样例与部署文档中、在服务端源码内缺少单一常量真相源。

本决策由 [Issue #703](https://github.com/CaiZongyuan/clinmesh/issues/703) 交付。

## Decision

在不降级密码算法、不将测试专用快速哈希器引入开发或生产路径、且不触动 `live` 世界账号初始化边界的前提下，为 `sandbox` 默认演示口令冷建库提供真实 `scrypt` 预哈希单事务种子路径：

1. **单一默认演示口令常量**：在 `apps/server/src/modules/identity/domain/accounts.ts` 定义唯一常量 `DEFAULT_DEMO_PASSWORD` 并经 `apps/server/src/modules/identity/ports.ts` 与 `apps/server/src/modules/identity/index.ts` 导出，与[部署指南](../../../guides/deployment.md)及环境样例中的 `CLINMESH_DEMO_PASSWORD` 默认值保持一致，消除散落硬编码。
2. **10 份独立随机盐真实 `scrypt` 预哈希表**：在 `apps/server/src/modules/identity/infra/prehashed-demo-accounts.ts` 中存放由 `better-auth/crypto` 原生 `hashPassword` 为 10 个合成账号各自独立生成 16 字节随机盐的真实 `scrypt` 哈希（`DEFAULT_DEMO_ACCOUNT_SCRYPT_HASHES`），并与 Better Auth 原生本地凭据标识（`provider_id = 'credential'`、`issuer = 'local:credential'`、`account_id = user.id`）保持 100% 校验格式兼容；映射表按 `SyntheticAccountEmail` 联合类型穷举键控，后续新增合成账号时类型检查会强制补齐对应预哈希。
3. **严格门控的单事务写入与回退机制**：在 `apps/server/src/modules/identity/application/identity-service.ts` 与 `apps/server/src/modules/identity/infra/identity-repository.ts` 中，当且仅当同时满足“当前世界为 `sandbox`”“未注入自定义测试 `passwordHasher`”“配置口令等于 `DEFAULT_DEMO_PASSWORD`”且“数据库处于冷建库态（`user` 表为空，并在 `BEGIN IMMEDIATE` 事务内二次核验防并发竞态）”时，在单个 SQLite `BEGIN IMMEDIATE` 事务内原子写入全部 10 条 `user` 与 10 条 `account` 记录的全部非空列（含 `email_verified = 0` 与毫秒整型 `created_at` / `updated_at`），使冷启动期执行 0 次 `scrypt` 计算；角色绑定与成员授权同样在单事务内幂等写入。凡自定义非默认口令、非冷库或 `live` 世界，一律自动回退 Better Auth 原生 `/api/auth/sign-up/email` 注册路径；已建库后的重复启动直接跳过账号创建并保持 `canonicalStateHash` 不变。

## Alternatives considered

- **在开发或 `sandbox` 运行时降级 `scrypt` 参数或放行测试专用 `fast-sha256` 哈希器**：会破坏开发／生产默认安全基线一致性，违背[CI 五组扩容分片、持久化缓存与服务端测试模板快照隔离](../testing/2026-12-03-ci-sharding-caching-and-server-test-snapshot.md)确立的“测试快速哈希器仅限显式测试夹具注入”隔离原则。
- **10 个合成账号共用同一随机盐与同一份预哈希密文**：虽可进一步减少常量体积，但违背每账号独立随机盐的密码学实践，也会让凭据表结构偏离 Better Auth 原生注册行为。
- **在非冷库增量补齐或 `live` 世界直接复用默认口令预哈希**：存在与既有用户状态冲突以及将 `sandbox` 演示口令机制泄露至 `live` 世界的风险；将快路径严格限定于 `sandbox` 冷建库且匹配默认常量可保持边界清晰，并把 `live` 世界账号初始化留待独立演进切片处理。

## Consequences

- `sandbox` 使用默认演示口令冷建库时启动阶段执行 0 次 `scrypt` 计算，全部 10 个合成账号仍由 Better Auth 原生 `scrypt` 登录链路实时校验，安全语义零妥协且重复启动完全幂等。
- 未来调整 `syntheticAccounts` 清单（例如多科室演示账号或随访护士账号）或更新 `DEFAULT_DEMO_PASSWORD` 时，须同步为新增／变更账号生成各自独立随机盐的真实 Better Auth `scrypt` 预哈希，并保持部署文档与环境样例同步。
- 持续集成通过结构化不变量（启动期 0 次 `scrypt` 计算、10 份盐互异、单事务落盘、原生登录全通及非默认口令／非冷库／`live` 回退）守卫该路径，不在 CI 中设置易受宿主机波动影响的绝对毫秒时钟阈值。
