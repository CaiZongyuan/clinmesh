---
name: clinmesh-app-builder
description: Build, validate, compile, and govern composable custom clinical apps in /apps using Host-Native App Manifests (AnalyticalQuery, Data Catalog datasetKey, dataset-explorer, research-evidence, retrieval-feed, OpenUI v2) or isolated React 19 TSX sandboxes (@clinmesh/app-sdk). Use when creating, editing, validating, or packaging /apps applications.
domain: app-builder
version: 1
audiences:
  - builtin-agent
  - cli-agent
roles: []
spaces:
  - apps
  - data
  - research
cliGroups:
  - apps
agentTools:
  - app_list
  - app_read
  - app_create_draft
  - app_upsert_draft
  - app_validate_draft
  - app_compile_tsx
  - app_run_analytical_query
  - read_clinical_playbook
references:
  - path: references/specialty-cohorts.md
    summary: Field catalogs, clinical targets, and missingness rules for specialty_diabetes_cohort, specialty_cardiovascular_cohort, and specialty_ckd_cohort.
  - path: references/sandbox-tsx-sdk.md
    summary: React 19 TSX sandbox authoring guide, @clinmesh/app-sdk hooks and components, SEP-1865 App Bridge RPCs, and esbuild self-healing rules.
---

# ClinMesh Composable App Builder

Build and iterate composable custom clinical apps (`/apps`) that combine Data Studio cohorts (built-in semantic models or arbitrary Zone 2 Data Catalog `assetId@version` assets), Research Studio evidence/projects/wiki/radar, unified medical Retrieval, and read-only Compute inspection.

Read [专病队列口径参考](references/specialty-cohorts.md) when binding specialty datasets, and [React 19 TSX 沙箱与 SDK 指南](references/sandbox-tsx-sdk.md) when authoring `sandbox-tsx` apps.

## Host-Native 声明式应用构建

1. **先盘点再新建**：调用 `app_list` 了解当前工作区已有应用与官方模板（含 `app-builtin-cardiorenal-evidence-hub` 组合模板）；优先基于现有结构或模板迭代，绝不凭空臆造字段名。
2. **显式声明最小权限 `capabilities`**：
   - `analytics`: `{ enabled: true, allowedDatasetKeys: [], allowMosaicSql: false, requireObservedOnly: false }`（仅需自定义 Mosaic SQL 时将 `allowMosaicSql` 设为 `true`；仅允许真实观测数据时设 `requireObservedOnly: true`）。
   - `research`: `{ enabled: true, scopes: ["projects", "evidence", "bundles", "wiki", "radar"], allowedProjectIds: [] }`（默认 `enabled: false`，严格只读 `exploratory-research-only`）。
   - `retrieval`: `{ enabled: true, allowedModes: ["fast", "balanced"], allowExternalProviders: false, allowedProviders: [] }`（自动剥离身份证/手机号/病历号）。
   - `compute`: `{ enabled: false, scopes: [] }`（仅在需查看作业与日志时开启 `["jobs", "logs"]`，严禁应用提交/发布计算作业）。
3. **数据查询绑定（`datasetKey`）**：
   - 在 `AnalyticalQuery` 中使用 `datasetKey`（兼容旧 `model` 字段）绑定 7 个内置语义模型（`his_encounters`、`his_observations`、`his_diagnoses`、`his_medications`、`specialty_diabetes_cohort`、`specialty_cardiovascular_cohort`、`specialty_ckd_cohort`）或任意已授权 Data Catalog 资产（`assetId@version`，支持原始大小写列名如 `LBXGH`）。
   - 计算达标率/控制率/阳性率务必使用 `agg: "ratio"`（`SUM(numerator) / NULLIF(SUM(denominator), 0)`），绝不对分组百分比再求 `avg`。
4. **多页与组合区块布局**：按「核心 KPI 与图表（`kpi-grid` / `chart`）」→「交互明细与透视（`data-table` / `pivot` / `dataset-explorer`）」→「科研证据与指南检索（`research-evidence` / `retrieval-feed`）」→「智能视图推演（`openui`）」→「合规跳转与助手交接（`action-bar` / `markdown`）」分层组织。
5. **合规动作边界**：`action-bar` 仅允许 `navigate-workspace`、`open-assistant`、`read-playbook` 或白名单 `his-operation`；严禁绕过 `Clinical Risk Tier` 写医嘱，严禁修改 `Disease Pack`。
6. **强制自愈闭环**：每次 `app_upsert_draft` 后必跑 `app_validate_draft`（`sandbox-tsx` 另跑 `app_compile_tsx`），将全部 `error` 归零后再提示用户预览或发布。

<!-- surface:cli-only -->
```bash
clinmesh apps list
clinmesh apps models
clinmesh apps get <appId>
clinmesh apps create --title "心肾代谢组合工作台" --specialty cardiology --runtime-mode host-native
clinmesh apps save-draft <appId> --input @app-draft.json
clinmesh apps validate <appId>
clinmesh apps compile --input @app-tsx.json
clinmesh apps query --input @app-query.json
clinmesh apps publish <appId> --share-scope personal
clinmesh apps export <appId> --format package
```
<!-- /surface:cli-only -->

## 质量体检、三档共享与打包治理

1. **跨 Epoch 留存与三档共享**：
   - `built-in`：官方只读模板，任意岗位可浏览并一键 Fork 为个人草稿；
   - `personal`：归属 Workspace + 当前 Actor，静态体检通过后本人可发布自用；
   - `workspace`：工作区共享，可配置 `allowedRoles` 白名单，须由 `administrator` 审批发布。
   - 应用定义跨 Epoch 持久留存，运行期所有查询严格锁定当前活跃 Epoch 与当前登录 Actor 权限。
2. **发布前三层体检（`AppValidator`）**：核查 Manifest Schema、`capabilities` 与区块权限一致性、`hisOperationCatalog` 权限交集、查询语义、OpenUI AST 预算、TSX 静态安全、相对发布版的结构 Diff 及上游依赖影响面（Impact Analysis）。
3. **双轨导出与 Fail-Closed 导入**：
   - 便携应用包（`clinmesh.app-package.v1`）：仅含 Manifest、查询定义、可选源码与 SHA-256 校验，强制剥离一切患者行数据、`Case Truth` 与凭证；导入时先执行 SHA-256 与安全预检，确认后一律落为当前用户 `personal` 草稿，绝不自动提权为 `workspace`。
   - 离线视图快照：单页静态 HTML / CSV / Vega-Lite JSON，内置零外链 CSP、数据血缘出处与临床免责声明。
