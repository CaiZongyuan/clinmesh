# Agent Note: 可选模块业务解耦、高值耗材预留中性路由与 FHIR 应用层跨模块写守卫

Status: implemented

## Problem

在 8 个可选插件提取完成之后，全院工作流与共享持久化层仍残留三类跨层耦合：

1. **核心住院业务与可选 `drg-cn` 路由耦合**：术前高值耗材预留原先挂在 `/drg/reservations` 路径下，关闭 `drg-cn` 插件时住院手术准备链路不可用，前端也缺少按 `enabledModules` 精准隐藏 `drg-cn`、`fhir-interop`、`voice` 入口的统一判定。
2. **住院患者页头隐式依赖 `/fhir/R5/*`**：关闭 `fhir-interop` 后，前端仍尝试请求 FHIR R5 接口获取患者性别与出生日期，导致核心临床界面出现退化报错。
3. **共享 `fhir_resource` 表缺乏写入属主约束**：多个业务模块共享 `fhir_resource` 持久化表，缺少资源级属主标记与应用层防跨模块覆盖守卫；同时不能引入 SQLite 触发器增加迁移维护负担。

## Decision

在后端中性路由、前端能力裁剪与 FHIR 仓储层落地三项解耦边界：

1. **中性路由与可选插件前端裁剪**：
   - 住院术前高值耗材预留由 `drg-cn` 迁回 `billing` 模块，在 [billing/http/routes.ts](../../../../apps/server/src/modules/billing/http/routes.ts) 下挂载于中性路径 `/api/his/v1/inpatient/admissions/:admissionId/material-reservations`，彻底移除旧 `/drg/reservations` 路径；关闭 `drg-cn` 时 `drg/*` 路由统一返回 `503 MODULE_DISABLED`，高值耗材预留继续完整可用。
   - 住院列表与详情响应直接返回患者性别与出生日期，消除对 `/fhir/R5/*` 的隐式依赖；前端通过 [module-availability.ts](../../../../apps/web/src/shell/module-availability.ts) 按运行时 `enabledModules` 统一控制 `drg-cn`、`fhir-interop`、`voice` 入口呈现与降级提示。
2. **`fhir_resource.source_module` 属主列与零触发器应用层写守卫**：
   - 通过 [0138_fhir-resource-source-module.sql](../../../../apps/server/drizzle/0138_fhir-resource-source-module.sql) 为 `fhir_resource` 新增 `source_module` 列（历史存量行默认 `'legacy'`），不新增任何 SQLite 触发器。
   - 在 [fhir-repository.ts](../../../../apps/server/src/infrastructure/sqlite/fhir-repository.ts) 提供 `forModule(moduleId)` 不可重绑视图（对已绑定模块视图再次调用 `forModule` 指向他方模块直接抛出 `CROSS_MODULE_WRITE_FORBIDDEN`），并在 `create`（含软删除行复活与显式归属移交）及 `update` 路径统一校验：禁止跨模块覆盖、禁止通过 `options.sourceModule` 伪冒他方模块或向非属主模块移交归属、仅允许 `FHIR_RESOURCE_OWNER_MODULES` 登记的合法属主模块接管 `'legacy'` 存量行。
3. **全模块写通道绑定**：
   - `CommandExecutor` 按操作归属模块自动绑定事务级 `transaction.fhir`，各核心与业务模块（含 `identity` 与 `live-init`）统一使用模块作用域 `FhirRepository`，避免新数据落盘为 `'legacy'`。

衔接关系：衔接[可选插件提取与预设默认状态统一](2026-12-08-optional-plugins-extraction-and-preset-defaults.md)，落实[可组合纵向模块运行切片与三层开源边界](../../proposed/architecture/2026-12-06-composable-vertical-slices-and-three-tier-oss-boundary.md)中的可选模块解耦与 FHIR 写属主边界。

## Alternatives considered

- **使用 SQLite `BEFORE UPDATE` / `BEFORE INSERT` 触发器强制拦截跨模块写入**：SQLite 触发器无法可靠读取同连接上当前调用方模块身份，且会放大后续表重建迁移的风险；在 `FhirRepository` 单一应用层写入入口执行强校验既能提供确定错误码与结构化明细，又保持数据库零触发器。
- **在关闭 `drg-cn` 时同时保留旧 `/drg/reservations` 兼容别名**：会造成同一业务同时存在两条写路径，违反操作目录单一路口约束并混淆插件禁用语义；直接切换至中性 `/material-reservations` 路由并删除旧路径更清晰。

## Consequences

- 关闭 `drg-cn`、`fhir-interop` 或 `voice` 任意可选插件后，对应禁用路由确定返回 `503 MODULE_DISABLED`，核心门诊、住院、耗材预留与患者页头均不受影响。
- 任何模块作用域 `FhirRepository` 均无法通过重绑 `forModule()`、复活软删除行或伪造 `options.sourceModule` 越权覆盖他方模块资源。
