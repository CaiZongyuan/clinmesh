---
name: clinmesh-platform-orchestration
description: Full-platform navigation, live page-state awareness, /chat drawer handoff, @ui-sdk/react form staging, deferred tool discovery, and persistent automation schedules/inbox across all ClinMesh spaces. Use when orchestrating cross-space tasks, inspecting or driving browser UI, or configuring reminders and digests.
domain: orchestration
version: 1
audiences:
  - builtin-agent
  - cli-agent
roles: []
spaces:
  - chat
  - clinical
  - research
  - data
  - apps
  - agents
  - settings
cliGroups:
  - automation
agentTools:
  - ui_get_platform_state
  - ui_open_space
  - ui_read_workspace
  - ui_navigate_workspace
  - ui_stage_form_draft
  - ui_act_workspace
  - ui_undo_agent_edits
  - list_platform_skills
  - read_platform_skill
  - tool_search
  - automation_schedule_list
  - automation_schedule_create
  - automation_schedule_toggle
  - automation_inbox_list
  - automation_inbox_ack
references: []
---

# ClinMesh Full-Platform Orchestration

Orchestrate work across all ClinMesh spaces (`/chat`, clinical workbench, `/research`, `/data`, `/apps`, `/agents`, `/settings`) by combining live page-state inspection, cross-space navigation handoff, domain-scoped `tool_search`, and persistent automation schedules.

## 跨空间导航与全屏聊天接力

<!-- surface:builtin-only -->
1. **先识别状态再操作**：调用 `ui_get_platform_state({})` 读取当前 `space`、`path`、`activeTab`、`availableTabs`、`entities`（如 `datasetKey`、`projectId`、`appId`、`encounterId`）及可见控件摘要。
2. **跨空间无缝跳转与抽屉接力**：当用户处于全屏 `/chat` 且要求查看或操作临床工作台、数据工作室、临床科研、自定义应用、个人 Agent 或系统设置时，调用 `ui_open_space` 传目标 `space` 与可选深链载荷（`tab`、`dataStudioTarget`、`researchTarget`、`appsTarget`、`settingsTarget`），并保持 `openAssistantDrawer: true`（默认），系统会自动将当前会话钉选到目标空间的右侧助手抽屉并等待目标视图就绪后继续对话。
3. **领域工具按需加载**：遇到非当前默认挂载的后端工具时，先调用 `tool_search({ domain: "his" | "data_studio" | "research_studio" | "compute" | "clinical_data" | "app_builder" | "automation" | "retrieval" })` 一次载入整组领域工具，再按需阅读对应平台 Skill（`read_platform_skill`）。
4. **安全与降级边界**：`ui_open_space` 仅允许站内白名单空间路径；若浏览器未连接（无头模式返回 `UI_BRIDGE_UNAVAILABLE`），直接改用后端只读或草稿工具完成任务并如实告知用户。
<!-- /surface:builtin-only -->

## 前端工作台导航与未保存表单协同

<!-- surface:builtin-only -->
1. **切换工作区栏位/页签**：直接调用 `ui_navigate_workspace({ target: "病历记录" })`（支持“问诊记录/患者对话”、“病历记录/病历栏”、“诊断”、“检验检查”、“处方”以及各空间 `SegmentedControl` 页签名称），系统自动驱动虚拟光标与页签高亮完成切换，默认放行无拦截。
2. **读取当前画面控件**：调用 `ui_read_workspace({})` 获取当前工作区全部可见控件（含 `ref`、`label`、`actions`、`items`、`value`）与 `humanEditedLabels`（医生手改未保存字段清单）；带 `[data-agent-hidden]` 与 `[data-agent-secret]` 的区域物理不可见。
3. **批量预填表单草稿**：调用 `ui_stage_form_draft({ changes })` 实时写入屏幕表单；内置手改锁自动跳过医生刚手改的字段绝不覆写，并支持 `ui_undo_agent_edits` 一键撤销。若当前位于 `/chat`，先调用 `ui_open_space` 切入目标空间再执行表单操作。
4. **通用界面交互与高危确认**：调用 `ui_act_workspace({ steps })` 可执行任意非黑名单控件的合法动作；命中带 `data-agent-confirm` 的高危提交按钮时门禁会拦截，改用对应后端审批工具（如 `batch_confirm_clinical_orders`）弹出医生一键确认卡片。
<!-- /surface:builtin-only -->

## 持久化定时任务与收件箱（Automation）

使用持久化定时调度管理随访提醒、数据源同步与前沿周报/日报；收件箱条目支持已读、延后提醒与归档。

<!-- surface:cli-only -->
```bash
clinmesh automation schedules list
clinmesh automation schedules create --title "每周心肾前沿简报" --cadence-kind cron --cron-expr "0 8 * * 1" --handler-key research.generateDigest
clinmesh automation schedules pause <scheduleId>
clinmesh automation schedules resume <scheduleId>
clinmesh automation schedules delete <scheduleId>
clinmesh automation inbox list --state unread --limit 20
clinmesh automation inbox read <inboxItemId> --state read
clinmesh automation inbox snooze <inboxItemId> --minutes 60
```
<!-- /surface:cli-only -->

- `automation_schedule_create` / `automation schedules create` 仅允许确定性白名单处理器（`reminder.notify`、`retrieval.syncDueSources`、`research.generateDigest`、`research.checkRetractions`）。
- 删除或修改他人/高影响计划前先核对 `scheduleId` 与当前角色作用域，操作完成后通过 `list` 确认最终状态。
