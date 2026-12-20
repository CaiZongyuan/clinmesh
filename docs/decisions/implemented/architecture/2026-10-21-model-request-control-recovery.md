# Agent Note: 三级模型请求准入控制、阶段检查点复用与未知派发恢复

Status: implemented

## Problem

一次逻辑临床模型任务往往跨越筛选、收敛、生成、格式修复、限流重发与独立语义核验多次实际请求；若仅在任务外层计数会漏掉内部重试消耗，若因病历同文保存推进版本号就作废建议、或在后段技术失败时丢弃已成功的前段结果，又会造成大量无谓重复调用。同时，当部署、Workspace 或单一功能停用模型、触及有限配额／并发上限／后台任务占比上限，或遇到网络中断／SDK `finish:error` 包装异常时，把控制拒绝标为业务失败会耗尽重试机会丢失待办，而把派发结果未知的请求自动重发则会造成不可控的重复计费；此外，自动化后台任务若无独立并发边界与交互优先保护，可能在高负载下挤占门诊／住院实时交互配额。

## Decision

在单 SQLite writer 内统一临床输入精确复用、持久阶段检查点、部署／工作区／功能三级请求准入预占与受控待办恢复，当前合同见[存储与事务](../../../architecture/storage.md)与[安全与可靠性](../../../architecture/security-and-reliability.md)：

1. **内容指纹解耦保存版本与跨阶段持久恢复**：临床建议有效性按规范化结构正文与完整来源内容指纹判定，与纯草稿保存版本号分离，同文保存不触发重复推理；患者问诊回答按待答医生轮次共享唯一持久执行，合并并发 `ask`/`retry`。多阶段建议任务按稳定阶段、批次、内容哈希与依赖关系持久化成功步骤，每次实际派发前原子预占任务请求包络，后段技术失败或人工显式“继续”（通过一次性受信执行单元授权）仅接续未完成步骤而不重跑已成功阶段；显式“重新生成”才采用最新输入、当前模型与新包络。
2. **部署、Workspace 与功能三级原子准入及非阻塞队列扫描**：部署配置文件、受审计 Workspace 政策与按需创建的功能级政策行（`model_usage_control` `STRICT` 表的 `deployment` / `workspace` / `feature` 三级 `scope_kind`）共同控制开关、自动重试、请求／Token／人民币限额、功能级并发上限（`concurrency_limit`）与部署／工作区后台占比上限（`background_share_percent`，默认 `50`）。每次尝试创建、功能级并发核验、三级配额预占与任务包络检查在同一 SQLite 短事务内按 `deployment -> workspace -> feature` 顺序原子完成，网络派发留在事务外：
   - **功能级并发计数与事务边界**：`begin()` 在同一事务内先写入 `in-flight` 尝试记录，再调用 `reserve()`；准入校验经部分索引 `model_usage_attempt_in_flight_feature` 统计同工作区同功能在途尝试数时显式排除当前未提交的 `attemptId`（`excludeAttemptId`），若在途数 `>= concurrency_limit` 则以 `MODEL_CONCURRENCY_LIMIT`（`scope: 'feature'`, `dimension: 'concurrency'`）拒绝并回滚整笔事务，不另设易漂移的独立并发计数器列。
   - **后台占比保护口径**：生效优先级取功能行已配置 `priority` 或功能默认优先级（`previsit_intake`、`followup_agent`、`clinical_digest`、`background_draft`、`external_document_extraction` 默认 `background`，其余 21 项默认 `interactive`）。当生效优先级为 `background` 且请求 `urgency !== 'urgent'` 时，在部署与工作区两层对每个有限维度（请求数、Token、人民币）以 `floor(limit * backgroundSharePercent / 100)` 为上限，按**未截零的预占后总占用**（`used + reserved + required > shareLimit`）裁决；即使当前已用已超过占比上限且本次预占上界为 `0`，依然触发 `MODEL_BACKGROUND_SHARE_LIMIT`，仅对外返回错误明细 `remaining` 时将负数截零。`interactive` 与 `urgent` 后台请求不受占比限制。
   - **恢复快照条件与拒绝归因**：`recoveryState(workspaceId, excludeAttemptId)` 将部署态、工作区态与全部已配置功能级配额及其当前 `inFlight` 计数（同样排除当前即将回滚的 `attemptId`）序列化为稳定控制快照；配额、并发或后台占比拒绝归入独立控制等待分类，不消耗业务重试次数，待在途尝试结算释放并发槽位或政策变更后快照改变即触发 `ModelTaskRecovery` 自动唤醒。拒绝持久化边界（`model_usage_control_rejection` `STRICT` 表）在保留原 `scope` 不变的前提下统一补齐调用方已知的 `feature` 标签（含工作区／部署账本损坏与预检拒绝路径）。
   - **结构化输出降级**：严格 JSON Schema 递归封闭对象并要求全部键，允许缺省的模型字段以可空值传输。严格请求返回 HTTP 400 且账本结算成功后，仅退还本步结构化尝试及其关联分类计数，保留派发标记。必选工具请求沿用原尝试类别，重新走完整准入和独立结算。这样单次生成也能切换格式，实际请求消耗仍受配额限制。已生成但校验失败的响应仍消耗尝试。
3. **严格区分已知未派发与派发未知，禁止未知结果自动重发**：仅明确未派发的请求释放预占，已知派发转为累计消耗。派发入口统一仅将明确鉴权拒绝、限流或非超时 Provider HTTP 错误结算为已知失败；超时、`408`/`504`、断流、SDK 包装的未知 `finish:error`、缺少有效核算终态帧或结算写库失败一律保留未决派发与次数占用，停止自动重发，仅在人工明确核对或显式授权继续后处理。结构化校验耗尽时透传封闭领域安全码（如 `investigation_output`），绝不落盘原始异常文本或模型输出正文。

## Alternatives considered

- **同文保存不递增草稿版本，或仅在进程内存合并并发问答**：前者破坏签署预览与并发编辑 CAS 语义，后者在故障或重启后仍会重复触发外部推理。
- **从留存明细表实时汇总已用配额，或把控制拒绝当普通技术失败定时重试**：清理旧明细会意外“恢复”配额，定时重试则会烧光业务机会并阻塞同队列其他任务。
- **单独维护可变 `in_flight` 计数器列，或先将后台占比剩余额度截零再比较预占需求**：前者在崩溃恢复或异常路径下容易与 `model_usage_attempt` 终态漂移，而基于部分索引在事务内直接计数并排除当前 `attemptId` 可与尝试状态保持单一真源；后者会在已用超过占比上限时放行预占为 `0` 的 `routine` 后台调用，绕过后台占比硬闸。
- **超时、取消或收到泛化 `finish:error` 后立即释放预占并自动重发**：在缺乏上游生成幂等与状态查询协议的前提下，无法证明远端未执行或未计费，保守挂起是唯一可审计边界。

## Consequences

所有模型生成均以账本可写与三级准入通过为硬前置，配额停用、功能并发打满或后台占比触顶时普通 HIS 读写、确定性业务与高优交互模型调用不受影响，释放并发槽位或恢复配额后挂起待办自动按原权限与输入有效性续跑，而派发未知请求绝不静默双发。Token、人民币计价与明细保留生命周期由[统一模型调用账本与分维度额度控制](2026-10-21-model-usage-accounting-control.md)协同管理。
