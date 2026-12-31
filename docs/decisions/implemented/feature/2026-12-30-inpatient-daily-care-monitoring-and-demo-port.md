# Agent Note: 住院每日照料监护、病区全景、3 床演示准备与右栏查房建议按主线架构移植

Status: implemented

## Problem

历史分支 `issue-1030-inpatient-monitoring` 实现了住院每日照料与健康监测（多轨遥测、标准三测单、24h 出入量、床旁血糖、SBAR 护理交班）、病区全景看板、3 床梯度演示准备以及住院右栏查房建议，但该分支基于早期的 `composition/` 启动结构分叉，且夹带了 `CLINMESH_PREVIEW_MODE`、`cn-renhe-preview`、自动跳过支付与 `Adult Reference Baseline` 兜底等预览特化改造，不能直接合入已演进为 `ModuleHost`、住院单轨待签批变更、`demoProfile` 双配置与 `<AdvicePortal>` 右栏架构的 `main`。

## Decision

按“1030 适配 main，绝不反向破坏 main”的原则，将核心住院临床价值分三层干净移植至 `main` 的当前模块边界与安全合同中：

1. **住院每日照料监护与病区全景（#1161）**：在 `packages/contracts`、`packages/core` 与 `apps/server/src/modules/inpatient/` 新增迁移 `0205_inpatient-daily-care-monitoring.sql`（3 张 `inpatient` 模块独占表）与 5 项操作（`inpatient.ward-monitoring.read`、`inpatient.monitoring.read` 及 3 项标为 `risk: 'high-risk-write'` 的监测写入），通过 `IdentityPort.resolveActorDisplayName` 严守跨模块 SQL 表归属；出入量统计提供北京时间自然日（`00:00–24:00`）、三甲护理统计日（`07:00–次日 07:00`）与带白/晚/夜三班拆解的「滚动 24h」三种切换口径；前端在 `apps/web/src/features/inpatient/` 落地病区床位全景看板、五维临床队列排序与「照料与监测」页签，对 `chart.js` 图表与标准三测单实施 `React.lazy` 懒加载以守住门诊首屏包体预算，同时保留住院医生默认页签、`clinical-proposal` 单轨签批栏与三态报告阅读。
2. **空白病区 3 床梯度演示一键准备（#1162）**：在 `case-simulation` 模块新增 `InpatientMonitoringDemoService` 与 `admin.inpatient-monitoring-demo.prepare`（`POST /api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare`），复用 `main` 的 `full-hospital` 配置、`cn-renhe-general` 默认 3 床与真实演练账号（`registrar`/`pharmacist`/`ward-nurse`/`inpatient-doctor`），在空白病区经真实业务命令与虚拟时钟（计划手术时间相对实时虚拟时钟留 `+5 分钟` 余量以兼容 `wall_anchor_ms` 实时走时，且终点锚定北京时间次日 `12:00`）准备周秀兰、赵德明（7 天演变高危）与林建国 3 床病例；`m1-outpatient` 由 `demo-profile-guard` 拦截返回 `403`，非空白病区返回 `409 INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY`，全程零外部模型调用且严格命中专病病例包 `Case Truth`。
3. **住院右栏红线预警、只读归因与人工确认 SBAR（#1163）**：在 `agent-runtime` 为 `inpatient.ward-monitoring.read` 与 `inpatient.monitoring.read` 增加紧凑只读投影（不暴露 `Case Truth`）；前端复用 `WorkspaceShell` 的 `<AdvicePortal>` 与 `ClinicianAssistantSidebar` 双页签右栏，仅在 `inpatient-doctor` 渲染 `InpatientAdviceRail`（打包在懒加载住院 chunk 中，零增加门诊首屏依赖），通过 `shell/inpatient-copilot-bridge.ts` 承接行内「AI 归因」跳转，SBAR 查房回应必须经医生在二次确认面板点击带 `agentResponsibility` 与 `data-agent-confirm` 的确认按钮后写入 `inpatient.daily-care.record`。

## Alternatives considered

- **直接 `git merge issue-1030-inpatient-monitoring`**：会触发 `composition/` 退役架构、`clinical-proposal` 住院单轨、`demoProfile` 与两百余处核心文件大面积冲突，并把 `CLINMESH_PREVIEW_MODE` 与自动跳过支付等破坏性演示路径带入主干，风险不可控，故否决。
- **在 `ClinicianAssistantSidebar` 或 `WorkspaceShell` 静态导入住院建议与 `chart.js` 组件**：会突破 `staff-entry-budget` 对门诊首屏 2 MB 预算与禁止共享 chunk 混入 `chart.js` 的硬门禁，故改为在住院懒加载工作区内经 `<AdvicePortal>` 注入并对图表组件做二次 `React.lazy`。
- **允许助手直接代写 `inpatient.daily-care.record` 或自动跳过空白病区守卫覆写旧住院数据**：违反高危写入人工确认边界与演练数据可预测性，故坚持 `risk: 'high-risk-write'`、页面二次确认与空白病区 `409` 守卫。

## Consequences

- 住院医生与病区护士在 `full-hospital` 下获得完整的病区全景监护、7 天多轨遥测、6 时点标准三测单、一键 3 床演示数据准备及右栏红线／SBAR 查房协作，且所有新增写入操作保持幂等、版本锁、FHIR 投影与完整审计。
- 门诊首屏构建预算（`verify:staff-entry`）、`m1-outpatient` 能力边界（`demo-profile-guard`）、住院单轨待签批变更、`inpatient-report-reader` 三态报告阅读以及默认 3 床医院包配置均保持零回归。
- 一键准备 3 床演示会占满默认住院病区全部 3 张床位；测试其他入院或转床场景需在重置演练后的新 Epoch 中单独准备专病病例包。
