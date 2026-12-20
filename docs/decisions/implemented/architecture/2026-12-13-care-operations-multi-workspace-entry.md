# Agent Note: 随访运营台采用多工作区允许集合路由、按模块条件放行与独立懒加载入口

Status: implemented

## Problem

在 W3 阶段，`followup-nurse` 尚未开放前端工作面，壳层采用“单岗位对应单一工作区”映射，无法同时满足两类纵向照护需求：一方面随访护士需要默认落至 `/care-operations` 且继续严格隔离在 `/consultation`、`/inpatient` 及临床签批之外；另一方面门诊医生需要保持 `/consultation` 为默认工作区，但在 `longitudinal-care` 启用时可以跨工作区进入 `/care-operations` 只读查看队列并返回接诊台而不被路由守卫强跳。同时，引入新工作面不得破坏 E4 职工端首屏 JS 未压缩体积严格 `< 2,000,000` 字节预算，也不得在 `P-01` 等关闭 `longitudinal-care` 的装配中暴露随访入口或诊间拉起通道。

## Decision

1. **多工作区“默认 + 允许集合”映射**：在 [routes.ts](../../../../apps/web/src/shell/routes.ts)、[module-availability.ts](../../../../apps/web/src/shell/module-availability.ts) 与 [web-app.tsx](../../../../apps/web/src/shell/web-app.tsx) 中引入 `roleWorkspaceAccess`（`defaultSection + allowedSections`）与 `isWorkspaceSectionAllowedForRole`：`followup-nurse` 默认且仅允许 `careOperations`（`/care-operations`），`outpatient-doctor` 默认 `consultation` 且在 `longitudinal-care` 启用时允许只读访问 `careOperations` 并一键返回 `/consultation`。当 `longitudinal-care` 关闭时，导航菜单、岗位切换器、职工账号创建下拉、路由守卫与服务端诊间拉起（`matchLaunchPractitionerRoles` 传入 `longitudinalCareEnabled`）统一隐藏或拦截随访入口。
2. **独立路由级懒加载与 E4 体积门禁**：随访运营台收敛于 `apps/web/src/features/longitudinal-care/`，由 [role-workspaces.tsx](../../../../apps/web/src/shell/role-workspaces.tsx) 经 `lazyWorkspace` 懒加载，并在 [staff-entry-budget.ts](../../../../scripts/verify/staff-entry-budget.ts) 新增 `careOperationsEntry` 对 `/consultation` 与 `/care-operations` 双入口同时执行 `< 2,000,000` 字节未压缩 JS 预算及零跨工作台泄露校验。
3. **纵向失效流与预哈希合成账号**：`syntheticAccounts` 新增 `followup@demo.clinmesh.local` 并补齐独立随机盐预哈希常量以维持冷启动 `0` 次运行时 `scrypt`；`/api/his/v1/workspace/events` 新增受 `ACCESS_JUDGMENT_PORT` 裁决的 `longitudinal` 失效事件族，驱动运营台在工作项变化或时钟推进时安全刷新队列。详见[前端架构](../../../architecture/frontend-architecture.md#应用职责)与[安全与可靠性](../../../architecture/security-and-reliability.md#照护团队与请求级执业岗位)。

## Alternatives considered

若为门诊医生复用“切换至 `followup-nurse` 岗位”才能查看随访队列，会破坏岗位最小权限与操作留痕且与单岗位医生账号冲突；若将随访运营台直接合入 `features/outpatient` 并随接诊页同步打入首屏，则会污染门诊首屏包体积并破坏垂域边界。

## Consequences

随访护士与门诊医生分别在各自责任与读写边界内共享 `/care-operations` 视图，不新增数据库迁移；运营台已接入 `identity.patient-channel.entry.issue`（`scopeKind: 'followup'`，仅人类本人、一次性链接与二维码仅在内存中展示一次）与 `longitudinal.work-item.outreach.list` 受权外发／原始问答查询，并随 `longitudinal` 失效流自动刷新，无需调整壳层路由与权限边界。
