# Agent Note: 发布前隔离制品门禁、双端入口验收与短性能回归守卫

Status: implemented

## Problem

生产产物隔离校验若仅保留静态字符串扫描，无法在无源码与无外网环境下实测构建后专病包 QuickJS 考场、内建语音适配器、职工端首屏 JS 预算与患者端 H5 真实入口；同时短性能门禁（`perf:ci`）退出根 `check` 与 CI `checks`、门诊目录退出文档门户触发路径清单后，打开病例隐藏模型调用、查询计划退化与设计系统文档漂移均可能绕过合并守卫。

## Decision

在保留[选择性并行 CI](2026-10-25-selective-parallel-ci.md)、[CI 文档站与本体构建按路径分流及生产启动解耦](2026-12-07-ci-docs-portal-path-split-and-startup-decoupling.md)与[制品考卷与仓库审计分离](2026-12-10-artifact-exam-and-repository-audit.md)既有边界的前提下，固化以下测试与发布前门禁：

- **独立发布前制品作业（`release-artifacts`）**：新增 `scripts/verify/verify-release-artifacts.ts` 与根脚本 `pnpm verify:release-artifacts`，串行运行隔离专病包考场（`verifyBuiltDiseasePackExam`）与隔离语音适配器（`verifyBuiltVoice`），并纳入根 `pnpm check`；`.github/workflows/ci.yml` 增加独立 `release-artifacts` 作业，在主线 `push` 与 `full` 计划中强制执行并由 `verify` 汇总，避免与 `checks` 中的浏览器入口验收争抢单机时长。
- **生产入口双端验收恢复**：`scripts/verify/verify-production-artifacts.ts` 在静态产物与 QuickJS 沙箱校验之后继续执行职工端真实首屏预算（`acceptStaffEntry`，严格 `< 2,000,000 B` 且零禁入模块）与患者端生产 H5 入口验收（`acceptPatientEntry`）。
- **短性能结构守卫回归主检查链**：`perf:ci` 恢复进入根 `package.json` `check` 与 `scripts/ci/ci.ts` `checks`；性能运行器在首诊准备后显式等待 `ambientTrigger.waitForIdle` 再重置 SQL 探针，隔离后台异步触发对队列与搜索热路径的干扰，并严格守卫打开患者病例零模型调用（`maximumLlmCalls: 0`）与索引计划约束。门诊医生队列通过批量查询科室目录（消除 `paged.flatMap` 逐行 N+1 读 `outpatient_catalog`）、合并多类型 `fhir_resource` 批量读取（`FhirRepository.readMultiTypeBatch` 合并 Encounter／Patient／Task 版本）及首页未满页免重复 `SELECT COUNT(*)`，将 `outpatient-queue-access-http` 查询／语句预算恢复至原始上限 `12`（实测 `11` 次/迭代）。`scenario-install-reset-application` 确定性写行上下限由 `637` 校准至 `640`，对应已合入 `d4c9ab9c` 的 3 行固定业务初始化数据：`data/hospital-packs/cn-renhe-general/pack.json` 新增心血管内科（`department-cardiology`，`outpatient_catalog` +1 行）以及 `apps/server/src/modules/case-simulation/application/scenario-service.ts` 新增门诊 302 诊室（`location-outpatient-cardiology-302`，`fhir_resource` +1 行、`fhir_history` +1 行）。
- **文档门户触发路径单一口径**：`.github/workflows/docs.yml` 与 `scripts/ci/ci.ts` 恢复 `apps/web/src/features/outpatient/**`，确保设计系统提取器扫描的门诊组件改动触发文档站构建与校验。

## Alternatives considered

- **将隔离专病包考场与语音适配器直接塞回 `checks` 串行链路**：会显著拉长每次前端或纯后端包 PR 的 `checks` 反馈时长，拆为独立 `release-artifacts` 作业可与 `unit`/`e2e` 并行执行且在主线与 `full` 计划保持阻断力。
- **仅在本地手工执行 `perf:ci` 或放宽零模型调用与查询结构约束**：无法在 PR 阶段阻断隐式模型调用和全表扫描回归，必须保留为 CI `checks` 强制门禁。
- **仅修改文档工作流而不同步 `DOCS_PORTAL_TRIGGER_PATHS`**：会导致文档站发布门禁与 CI 分流口径漂移，破坏 `scripts/ci/ci.spec.ts` 单一口径守卫。

## Consequences

- 主线 `push` 与 `full` 计划必须同时通过 `checks`（含 `perf:ci` 与 `verify:prod-artifacts`）、`offline-smoke` 与 `release-artifacts`，`verify` 缺失或跳过任一必选作业即失败关闭。
- 隔离专病包考场复制运行依赖时同步纳入外置的 `@earendil-works/pi-ai`，`forbid-source.mjs` 与 `forbid-install-source.mjs` 先对路径执行 `fileURLToPath`、`path.resolve` 与 `fs.realpathSync` 规范化，仅放行隔离目录 `node_modules/` 内确需加载的五处第三方编译依赖路径（`google-auth-library/build/src/`、`gaxios/build/cjs/src/`、`gcp-metadata/build/src/`、`google-logging-utils/build/src/`、`ecdsa-sig-formatter/src/`），并继续拦截项目 `/src/`、仓库 `node_modules`、`..` 穿越、软链逃逸、未列明依赖 `/src/`、`.git/`、`dsap-golden-baseline` 与 `case-simulation/domain`。
- 完整门禁清单与 CI 作业矩阵以[测试策略](../../../TESTING.md#github-ci-的检查选择与并行)为唯一现行说明。
