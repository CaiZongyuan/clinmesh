---
name: clinmesh-compute
description: Persistent Compute Runtime job inspection, log streaming, trusted-sql analytical execution, administrator-approved local-uv script submission, and job cancellation. Use when checking compute providers, running DuckDB SQL/Python analytics jobs, or inspecting compute logs.
domain: compute
version: 1
audiences:
  - builtin-agent
  - cli-agent
roles:
  - administrator
  - outpatient-doctor
  - inpatient-doctor
  - medical-records
spaces:
  - data
  - research
  - apps
cliGroups:
  - compute
agentTools:
  - compute_list_providers
  - compute_list_jobs
  - compute_get_job
  - compute_get_logs
  - compute_submit_job
  - compute_cancel_job
references: []
---

# ClinMesh Compute Runtime

Inspect compute providers and jobs, stream structured logs, run read-only `trusted-sql` analytical jobs, and manage administrator-gated `local-uv` executions without exposing host filesystem paths or auto-publishing unverified outputs.

## 作业巡检、日志追踪与受控提交

1. **先查可用引擎与既有作业**：调用 `compute_list_providers` 确认当前启用的计算引擎（`trusted-sql` / `local-uv`），调用 `compute_list_jobs` 与 `compute_get_job` 检查近期作业状态，避免重复提交相同幂等键。
2. **流式日志排障**：作业失败或耗时较长时，用 `compute_get_logs` 按 `cursor` 和 `stream`（`stdout` / `stderr` / `combined`）分页读取日志；所有宿主机绝对路径（`workDir`、`stdoutPath`、`stderrPath`、`lockedEnvDir`）由服务端自动脱敏。
3. **提交与审批红线**：
   - `trusted-sql`：受控只读 SQL 分析作业，可在 `timeoutMs <= 30000` 时开启 `waitForCompletion: true` 短时等待结果。
   - `local-uv`：仅限 `administrator` 角色；内置助手提交时必须暂停并弹出确认卡片，获管理员显式批准后方可执行。
   - **禁止自动发布**：内置助手的 `compute_submit_job` 强制锁定 `allowPublishOnVerify: false` 且不暴露 `compute publish` 工具；将计算产物正式发布为 Catalog 资产仅由管理员通过 CLI 或人工审批执行。
4. **安全取消**：调用 `compute_cancel_job` 终止当前工作区排队中或运行中的作业，并再次读取状态确认终态。

<!-- surface:cli-only -->
```bash
clinmesh compute providers
clinmesh compute list --status running --limit 20
clinmesh compute status <jobId>
clinmesh compute logs <jobId> --cursor 0 --limit 100
clinmesh compute submit --input @compute-job.json --wait
clinmesh compute cancel <jobId>
clinmesh compute publish <jobId>
```
<!-- /surface:cli-only -->
