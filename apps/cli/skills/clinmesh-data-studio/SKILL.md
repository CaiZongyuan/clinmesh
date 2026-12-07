---
name: clinmesh-data-studio
description: Data Studio catalog search, dataset schema/profile inspection, Policy Gateway checks, Perspective/Mosaic read-only analytics, Explorer view push, Zone 2 Data Pack governance, patient record snapshots, collaboration trajectories, and optional lakehouse/mirage exploration. Use for any /data, analytics, dataset, or clinical snapshot task.
domain: data-studio
version: 1
audiences:
  - builtin-agent
  - cli-agent
roles:
  - administrator
  - outpatient-doctor
  - inpatient-doctor
  - medical-records
  - triage-nurse
  - ward-nurse
  - pharmacist
  - lab-technician
  - radiologist
spaces:
  - data
  - clinical
  - apps
cliGroups:
  - data
  - analytics
  - clinical
agentTools:
  - data_search
  - data_inspect
  - data_profile
  - data_query_preview
  - data_list_sources
  - data_get_policy
  - explorer_generate_view
  - virtual_patient_draft
  - clinical_records_list
  - clinical_record_get
  - clinical_record_create_snapshot
  - clinical_trajectories_list
  - clinical_trajectory_get
  - lakehouse_status
  - lakehouse_list_tables
  - lakehouse_query_table
  - mirage_status
  - mirage_exec
references: []
---

# ClinMesh Data Studio & Analytics

Discover datasets, inspect schemas and DuckDB Table 1 quality profiles, run bounded read-only Perspective/Mosaic queries, push interactive Explorer views into `/data`, manage Zone 2 Data Packs, and inspect de-identified patient snapshots and collaboration trajectories.

## 数据目录检索、Schema 检查与只读分析预览

先检索并检查数据集真实字段与 `nature` / `classification`，再执行分析或生成探索视图，绝不凭空臆造字段名或缺失值。

1. **发现与检查**：用 `data_search`（或 `clinmesh analytics datasets`）定位数据集标识（内置 7 个语义模型如 `specialty_diabetes_cohort`、`his_encounters`，或任意 Zone 2 Catalog 资产 `assetId@version`），用 `data_inspect` 获取真实列类型与血缘，用 `data_profile` 检查缺失率与分布。
2. **受控预览查询**：用 `data_query_preview` 执行 Perspective 多维汇总或受控 Mosaic `SELECT ... FROM dataset` 只读 SQL 预览（最多 50 行 / 12 KB 截断，经过 Policy Gateway 与 LLM 数据出境护栏）。
3. **生成并推送队列探索视图**：用 `explorer_generate_view` 生成经字段校验的 `chartjs` / `vegalite` / `perspective` / `mosaic` 规范；设置 `pushToExplorer: true` 可一键跳转 `/data` 队列探索页并应用视图。
4. **策略与数据源检查**：用 `data_get_policy` 查看工作区数据治理策略（`observed` vs `simulated` 与外发红线）；管理员可通过 `data_list_sources` 查看数据源配方（凭证自动脱敏）。

<!-- surface:cli-only -->
```bash
clinmesh analytics datasets
clinmesh analytics inspect specialty_diabetes_cohort
clinmesh analytics profile specialty_diabetes_cohort
clinmesh analytics semantic --input @semantic-batch.json
clinmesh analytics perspective --dataset specialty_diabetes_cohort --limit 50
clinmesh analytics mosaic --dataset specialty_diabetes_cohort --sql "SELECT risk_tier, COUNT(*) AS n FROM dataset GROUP BY risk_tier" --limit 50
```
<!-- /surface:cli-only -->

## Zone 2 数据资产、数据包与远程源治理

<!-- surface:cli-only -->
```bash
clinmesh data list --profile <profile> --category research
clinmesh data inspect <asset-id> --profile <profile>
clinmesh data schema <asset-id> --profile <profile>
clinmesh data sync --profile <profile>
clinmesh data pack list --profile <profile> --scope workspace
clinmesh data pack verify --profile <profile> --pack-id <id> --version <version>
clinmesh data pack activate --profile <profile> --pack-kind dataset-package --pack-id <id> --version <version> --scope workspace
clinmesh data pack switch --profile <profile> --pack-kind dataset-package --pack-id <id> --version <version> --scope workspace
clinmesh data pack rollback --profile <profile> --pack-kind dataset-package --pack-id <id> --scope workspace --target-version <version>
clinmesh data pack export --profile <profile> --pack-id <id> --version <version> --output-dir <dir>
clinmesh data pack import --profile <profile> --bundle-dir <dir>
clinmesh data pack push --profile <profile> --remote-id <id> --pack-id <id> --version <version>
clinmesh data pack pull --profile <profile> --remote-id <id> --pack-id <id> --version <version>
clinmesh data remote list --profile <profile>
clinmesh data remote discover --profile <profile> --remote-id <id>
```
<!-- /surface:cli-only -->

- **两区数据合规红线**：Zone 2 导入真实去标识数据集必须携带 `deidentification.noDirectIdentifiers: true` 声明；`Case Truth`、隐藏真值与未脱敏原始 PHI 永久物理隔离；模型不可直接读取医疗影像或病理切片像素。

## 病历快照与人机协同轨迹（Clinical Data）

读取或导出 `Patient Record Snapshot v1` 与 `Collaboration Trajectory v1` 时，系统自动双层剥离模型 CoT（思维链）、隐藏真值与凭证，并强制受当前会话绑定患者范围约束（非管理员禁止跨患者越权读取）。

<!-- surface:cli-only -->
```bash
clinmesh clinical records list --profile <profile> --patient-id <id>
clinmesh clinical records inspect <exportId> --profile <profile>
clinmesh clinical records export --profile <profile> --patient-id <id> --deid-method synthetic --deid-no-direct-ids
clinmesh clinical traces list --profile <profile> --patient-id <id>
clinmesh clinical traces inspect <exportId> --profile <profile>
clinmesh clinical traces export --profile <profile> --patient-id <id> --deid-method synthetic --deid-no-direct-ids
```
<!-- /surface:cli-only -->

## 可选探索插件（Lakehouse / Agent Mirage）

当工作区挂载了只读湖仓或 Agent Mirage 插件时，优先调用 `lakehouse_status` / `lakehouse_list_tables` / `lakehouse_query_table` 与 `mirage_status` / `mirage_exec`；未启用时明确告知用户当前未挂载该可选插件。
