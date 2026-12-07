# Agent Note: pi-codemode 收敛为默认关闭的可选只读执行策略

Status: implemented

## Problem

ClinMesh 内置临床助手早期默认常开 QuickJS `codemode` 沙箱，并允许除 `risk: 'high-risk-write'` 外的全部操作（含病历/诊断/处方/检验草稿、预检命令、非高危写入与问诊宏）在脚本内执行。该模式在真实临床与演进治理中暴露出四类边界问题：

1. **启动期与提示词常驻负担**：所有工作区无论是否需要脚本编排，都会在服务启动期静态加载 `@earendil-works/pi-durable/codemode` 与 `@earendil-works/pi-codemode`，并向每轮系统提示词、临床操作指引与命名空间说明注入 `codemode` 提示与工具声明。
2. **脚本副作用面过宽**：在 QuickJS 脚本内部允许调用 `draft`、`preview`、常规 `command` 写入以及 `macro_consultation_ask`、`propose_clinician_preference` 等状态变更工具，容易把多次写操作或版本号循环试探折叠进不透明脚本，削弱每步写入的可审计性与模型直调可观测性。
3. **跨表面口径失配**：能力清单（`GET /api/agents/capabilities` 与 `list_agent_capabilities`）、管理设置页、运行时 Skills 与文档门户均把 `codemode` 描绘为常开且可写草稿的默认通道，无法真实反映工作区级开关状态。
4. **评测与运行解耦不足**：基准测试的 `B6-hybrid-codemode` 臂静态导入 `codemode` 依赖且假设工作区常开，在工作区默认关闭代码执行后缺乏容错边界。

## Decision

将 `pi-codemode` 收敛为**工作区级默认关闭、仅限管理员启停、开启后仅编排只读查询**的可选执行策略，部分取代[Clinician Assistant 双轨高危审批与单一 Clinical Risk Tier 真源](./2026-11-30-clinician-assistant-approval-and-risk-tier.md)中关于 `codemode` 常开及脚本内执行草稿/预览/准备写入的表述，并同步更新[后端操作面提案](../../proposed/architecture/2026-11-28-backend-operation-projections-and-progressive-guidance.md)与[前后端双轨协作提案](../../proposed/architecture/2026-11-28-clinician-assistant-ui-sdk-park-bridge.md)：

1. **工作区级管理员开关与无新表持久化**：
   - 在智能体运行时以 `pi-durable` 会话级配置文档 `ClinMeshExecutionPolicyConfigDoc` 持久化按 `workspaceId` 隔离的 `codeExecutionEnabled` 状态（默认 `false`），与协作画布和工具调用反思配置同构，不新增业务 SQLite 表。
   - 通过 `GET /api/agents/execution-policy` 读取当前工作区策略，仅 `administrator` 岗位可经 `PATCH /api/agents/execution-policy` 修改（非管理员返回 `403`）；前端仅在「设置 → 模型与服务商」向管理员渲染并切换「代码执行」开关。
2. **关闭时零挂载、零提示词暴露与运行期懒加载**：
   - 工作区开关关闭时，临床助手会话既不注册 `codemode` 扩展也不挂载 `codemode` 工具；系统提示词、临床 Playbook、工具命名空间说明与能力清单均不出现代码执行或沙箱引导。
   - `@earendil-works/pi-durable/codemode` 与 `@earendil-works/pi-codemode` 保留包依赖声明，运行期改为仅在存在已开启工作区（启动恢复或管理员开启）时通过动态 `import()` 懒加载并向运行时注册表动态安装。单进程内从未开启过代码执行时零加载上游模块；任一工作区开启后 ESM 模块驻留于 Node 模块缓存，再次关闭时立即从所有会话卸载工具、提示词与能力暴露。
3. **开启后严格限定只读查询（`mode: 'query'`）**：
   - 在 `packages/contracts/src/agent-capabilities.ts` 定义统一判定 `isHisOperationCallableFromCodeExecution(op)`（仅非硬黑名单且 `mode === 'query'` 且 `risk === 'read'` 的目录操作返回 `true`）。
   - `hisOperationCatalog` 工具的可调用方收紧为：仅满足上述只读查询条件的操作设置 `callers: ['model', 'tools']`；全部 `draft`、`preview`、`command`（含常规写与高危写）均设置 `callers: ['model']`。
   - 目录外写入或状态变更工具（`macro_consultation_ask`、`propose_clinician_preference` 及可选探索命令工具）一律设置 `callers: ['model']`，仅允许模型顶层直接调用；草稿保存与预检各自走独立直调工具。
4. **能力清单、基准测试与全仓口径同步**：
   - `agentCapabilitiesManifestSchema` 新增 `codeExecutionEnabled` 字段，`GET /api/agents/capabilities` 与 `list_agent_capabilities` 按当前工作区开关实时列出或隐藏 `codemode`。
   - 智能体基准测试保留可执行的 `B6-hybrid-codemode` 臂（同改为动态导入与只读 `mode: 'query'` 权限），入口支持在关闭策略下容错降级而不触发动态加载或异常中止。
   - 临床与共享运行时 Skills、文档门户与架构/产品文档统一对齐“可选只读执行策略、默认关闭、开启后仅编排只读查询”口径，详细运行时边界见[Agent 接入与能力边界](../../../architecture/agent-integration.md)与[临床助手能力与协作指南](../../../guides/agent-capabilities.md)。

## Alternatives considered

- **彻底删除 `@earendil-works/pi-codemode` 依赖与 B6 基准臂**：会丧失后续受控科研/多表并行只读聚合实验与历史基准复现能力，且增加未来重新接入成本。
- **保留常开 `codemode` 仅收紧为只读**：仍会在默认会话中常驻加载 QuickJS WASM 运行时与提示词开销，不符合按需装配和最小暴露面原则。
- **在 `codemode` 内继续允许 `draft` 与 `preview`**：会把多步草稿写入、乐观锁冲突与预检状态藏入脚本内部，不利于医生在工作台逐项核查助手动作与独立审计。

## Consequences

- 新建工作区默认零加载 `pi-codemode` / `pi-durable/codemode`、零挂载 `codemode` 工具、零提示词与能力清单暴露，显著降低默认临床助手的启动与首轮上下文开销。
- 管理员按需开启后，工作区内现有及新建会话即时生效，且可在关闭后立即从后续轮次撤回工具与提示词暴露；开启期间所有非 `mode: 'query'` 操作及目录外写入工具在 `codemode` 内被确定性拒绝。
- 业务 SQLite schema 保持零变更，上游依赖声明与 B6 基准臂得以保留；未来若扩展工作区级执行策略，可继续在 `ClinMeshExecutionPolicyConfigDoc` 与 `/api/agents/execution-policy` 边界上演进。
