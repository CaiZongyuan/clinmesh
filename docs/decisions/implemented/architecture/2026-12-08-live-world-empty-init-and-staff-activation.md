# Agent Note: 真实世界空库初始化、职工一次性哈希激活与工作区作用域治理收口

Status: implemented

## Problem

在完成 `worldMode` 启动锁与 8 项部署策略之后，面向真实医院首次空库上线仍缺少四块闭环能力：

1. **真实世界缺少独立空库初始化入口**：`live` 模式不允许自动写入演示场景或合成账号，需要安全、原子的空库初始化工具创建唯一常驻工作区、唯一常驻 Epoch、`wall` 业务时钟、诊断系统主体、医院组织/科室/病区及首位人类管理员，且严禁经 CLI 参数或环境变量泄露管理员明文密码。
2. **职工账号发放与激活缺少最小信任链路**：管理员需要能在 `sandbox` 与 `live` 下创建多科室/全院/病区职工账号，但管理员不能查看或代设职工密码，且明文激活码绝不能写入 SQLite、命令回执、遥测日志、URL 查询参数或暴露给任何内置助手/外部 Agent。
3. **`live` 模式界面与数据包作用域残留沙盒假设**：数据治理服务部分路径此前硬编码 `workspace:workspace-demo`，在非默认工作区（尤其是 `live` 初始化工作区）启动或切换数据包时会发生作用域串写；前端设置页在 `live` 模式下仍展示切 Epoch 文案。

## Decision

衔接[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)、[Runtime Assembly Profile v2、workspace.world_mode 启动前世界校验与能力矩阵](2026-12-08-runtime-assembly-profile-v2-and-world-mode-lock.md)与[预设启动矩阵、FHIR 按切片裁剪与放开真实世界启动](2026-12-09-preset-boot-matrix-fhir-slice-pruning-and-live-boot.md)，落实[可组合纵向模块运行切片与三层开源边界](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)及[live 单节点运行基线](../../proposed/architecture/2026-12-06-live-single-node-operations-and-on-prem-ai.md)中的真实世界初始化与世界隔离边界，在初始化工具、身份模块、数据治理、前端设置/激活页与管理员 CLI Skill 中落地四项机制：

1. **真实世界空库初始化与启动守卫**：
   - 新增 [live-init.ts](../../../../apps/server/src/live-init.ts) 与 [live-init-cli.ts](../../../../apps/server/src/live-init-cli.ts)，强制要求持久化空库、在写库前校验口令与完成 scrypt 哈希、拒绝一切密码 CLI 参数与环境变量（仅接受隐显 TTY 或 stdin 输入），支持可重复 `--department <id:name>` 与 `--ward <id:name:deptId>` 参数，并在 `BEGIN IMMEDIATE` 事务内复核空库后原子落库工作区、常驻 Epoch、`wall` 时钟、系统主体、机构/病区（归属 `hospital-catalog` 模块）与管理员人员/岗位（归属 `identity` 模块）。
   - `identity` 模块在 `createIdentityModule` 与 `identityModule` 两条装配路径的 `start()` 阶段统一校验所有 `live` 工作区均存在已激活管理员账号，缺失时以 `LIVE_ADMINISTRATOR_REQUIRED` 拒绝启动。
2. **纯人类职工账号创建与 24 小时一次性 SHA-256 哈希激活**：
   - 在 [identity-service.ts](../../../../apps/server/src/modules/identity/application/identity-service.ts) 实现 `identity.staff-account.list` 与 `identity.staff-account.create`（`risk: 'high-risk-write'`、`identities: ['human']`、`roles: ['administrator']`、`idempotency: 'required'`），校验必选科室（医院本级标示“全院出诊”）及住院医生/病区护士必选病区，通过 `transaction.fhir` 绑定 `'identity'` 属主，并将邮箱唯一性检查收敛到事务内执行以保证同 `Idempotency-Key` 重试按契约返回 `IDEMPOTENCY_KEY_REUSED`。
   - 将 `identity.staff-account.create` 纳入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 与 `isHardBlacklistedHisOperation`，同时在内置助手 `executeHisOperation` 增加防御性拒绝，杜绝明文 `activationCode` 进入 `pi-durable` SQLite 或模型上下文；`command_receipt` 持久化响应主动剥离 `activationCode`。
   - 激活码仅在 Better Auth `verification` 表中存储 SHA-256 哈希（24 小时 TTL）；公开页面 [staff-activation-page.tsx](../../../../apps/web/src/shell/staff-activation-page.tsx) 与设置页 [staff-accounts-settings-page.tsx](../../../../apps/web/src/features/settings/staff-accounts-settings-page.tsx) 统一采用 URL Fragment（`/activate#code=...`）交付，挂载读取后立即 `window.history.replaceState(null, '', window.location.pathname)` 擦除地址栏；激活接口 `/api/auth/staff-activation/complete` 在单事务内原子 `DELETE ... RETURNING` 消费哈希并写入职工自设密码（12–128 位，不限字符类别），过期返回 `410 ACTIVATION_CODE_EXPIRED`，重放或无效返回 `400 ACTIVATION_CODE_INVALID`。
   - 同步更新 [clinmesh-administrator/SKILL.md](../../../../apps/cli/skills/clinmesh-administrator/SKILL.md) 命令示例（含 `--yes`）。
3. **消除 `workspace:workspace-demo` 硬编码与 `live` 前端文案收口**：
   - 在 [data-governance-service.ts](../../../../apps/server/src/modules/data-governance/application/data-governance-service.ts) 删除 `DEFAULT_WORKSPACE_SCOPE` 硬编码常量，全部目录同步、数据包激活/切换/回滚与装配剖面同步统一使用当前运行时工作区作用域 `this.#defaultWorkspaceScope`；`schemas.ts` 中 `scope` 改为可选并由服务层缺省回落。
   - 在 `live` 模式下隐藏虚拟时间控制、“应用并开启新 Epoch”按钮/弹窗，并将数据包说明卡与回滚弹窗文案收口为真实世界单一常驻 Epoch 说明。

## Alternatives considered

- **通过查询参数 `/activate?code=...` 传递一次性激活码**：查询参数会被反向代理访问日志、服务端请求日志与浏览器 `Referer` 捕获，增加一次性激活码泄漏风险；改用 URL Fragment（`#code=...`）并在前端挂载读取后立即 `history.replaceState` 擦除地址栏，可避免激活码经网络与历史记录泄漏。
- **允许 `identity.staff-account.create` 通过内置临床助手 Park 确认卡执行**：即便需要操作员确认，工具返回值仍会被写入 `pi-durable` 对话 SQLite 并回传给 LLM 上下文，直接违背明文激活码零落盘与零入模型红线；将其硬拉黑出助手工具与外部 Agent Grant 并保留纯人类管理员界面与 CLI 入口是唯一安全方案。

## Consequences

- 真实医院空库可通过标准 CLI 无密码参数完成原子初始化并直接以 `live` 模式启动，零演示数据或 `'legacy'` FHIR 行残留。
- 职工激活码全生命周期不在 SQLite、命令回执、日志、追踪或 LLM 上下文中留存明文；多工作区（含 `live` 与自定义 `sandbox` 工作区）的数据包目录绑定完全隔离，零 `workspace:workspace-demo` 串写。
