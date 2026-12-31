# Agent Note: 融合智能预问诊、就诊事实与医生交接

Status: implemented

## Problem

在[预问诊任务与交接](2026-12-17-previsit-task.md)与[预问诊会话与事实批次](2026-12-18-previsit-agent.md)落地后，多步交互问诊体验、流式预览、语音听写与朗读、多页资料识别核对、免入库独立试诊、医生七项白名单病历导入、只读过程监控与四类服务模型独立配置仍分散在不同路径中。若各自保存事实、附件或会话状态，患者改口更正可能让旧值混入病历，迟到的流式结果或识别结果可能覆盖已经交出的版本，独立试诊也可能污染正式任务表或把未确认候选泄露给医生。

## Decision

全链路统一以预问诊任务、`visitFacts` 版本链与冻结交接包作为唯一事实源，患者核对清单、医生小结、七项白名单病历导入建议与过程回放共同消费同一份可追溯事实与出处。

### 任务基线、候选隔离与多步流式问诊

`0202_previsit-task-baseline.sql` 引入的 `previsit_task_utterance` 与 `previsit_task_supplement` 基线明确区分已受理原话、候选事实工作区与交接后补充。[`multi-step.ts`](../../../../apps/server/src/modules/previsit/multi-step.ts) 在 `pi-durable` 会话上运行受限多步工具循环（工具与步数有界、动态加载 Skills 与专科知识，出站推理全程经 `ByokSsrfGuard` 与 `external-llm` 策略放行），流式输出经 SSE 下发 `progress`、`preview`、`complete` 与脱敏 `error`；提交前候选仅驻留隔离工作区，不向医生端泄漏。命令写入以 `Idempotency-Key`、`revision` 与 `expectedFactsVersion` 执行事务级检查，重放、双击提交、完成事件丢失或服务重启均自动对账且不重复写入；预算耗尽、上游异常或格式错误时保存原话并平滑降级。交接与首次接诊在事务内锁定唯一回执，未完成核对时标明状态且拒绝晚到的流式结果改写交接；交接后追加的陈述独立保存为补充记录，保留原交接版本。

同一条回答可能涉及多个症状，记录事实和修正工具参数都占用[单轮预算](../../../architecture/outpatient-workflows.md#诊前补充病史)。[执行器](../../../../apps/server/src/modules/agent-runtime/application/previsit-agent.ts)统一限制步数和工具次数，接近上限时提示优先暂存事实，只剩一次工具调用或两步时仅开放终结工具。这样既能保留生成回复的机会，又不会把未提交的候选事实当成已确认事实。任务另存预算失败码和计数，即使会话追踪不可用，仍可区分模型步数耗尽和工具批次越界。诊断只记录预定义原因，不包含模型输出或工具参数。

### 患者端 H5、语音交互与资料识别门禁

[`previsit-app.tsx`](../../../../apps/patient-h5/src/previsit-app.tsx) 保持 [React 19 与三子路径 OpenUI 隔离](2026-12-15-patient-h5-react19-and-shared-openui.md)，仅依赖 `zod/mini` 与允许的患者端模块并维持零内联样式严格 CSP。桌面提供响应式手机外框，小屏与窄高窗口退回全屏流式布局以确保输入框与上传入口无遮挡；聊天内通过 `@clinmesh/openui/patient` 渲染 10 类受控交互控件（移除冗余自由输入卡片，单选与多选统一为无框胶囊，三视角人体图经 OpenUI 懒加载）。语音能力复用服务端 `voice` 模块并经患者通道限定作用域（仅允许继承服务端配置或管理员配置的共享百炼语音凭据，不跨主体读取普通职工个人密钥）：点击语音按键后输入栏单排原地切换为「按住说话」，松手转写完成后直接发送（仅在权限拒绝或断网残缺时回退至文本草稿），支持上滑取消与短按防误触；朗读提供开关、停止、重播与倍速控制。资料识别沿用患者资料上传通道并支持 `report`、`medication-box`、`prescription`、`other`、`irrelevant` 与 `unrecognized` 分类：仅当管理员显式配置专用 `vision` 服务且经 `ByokSsrfGuard` 与 `external-llm` 放行时，将合成／授权图片去元数据重编码后瞬时发往该专用视觉识别器提取结构化摘录（像素绝不进入对话模型、临床助手、SQLite、日志或 Git），服务端在同级只读识别存储中保存分类、摘要与重复标识而不改写原始 `DocumentReference` 版本；单张识别失败不阻塞同批其余卡片且同键重试不重复建档，同会话已上传资料（含首诊未核验会话）刷新可自动回填卡片，撤回与识别返回存在竞态时由事务双重校验拦截晚到结果，药盒与处方识别结果受守卫约束不能直接生成在用药事实。

### 独立试诊池与统一模拟入口

正式入口刷新后恢复原任务，失效、过期或完诊入口绝不降级到试诊。直接访问未携带正式凭证的 `/p/previsit` 时进入 [`ephemeral-tasks.ts`](../../../../apps/server/src/modules/previsit/infra/ephemeral-tasks.ts) 支撑的独立内存试诊槽位池（默认容量 15 槽位、按最久未用淘汰、零 SQLite 写入），刷新或主动重新试诊即新建隔离会话；槽位淘汰同时使旧凭据与监控查询失效。黄金案例模拟统一复用多步问诊逻辑并持久化用户选择的模式，医生提前接诊时向双方发送取消信号并确保模型只见授权患者信息。

### 医生交接、七项病历导入与监控配置

医生端在顶部单行参考条（默认收起、按病例记忆展开态并透出主诉／风险／待核验徽标）的单一交接面板展示疑似风险原话与时间、已整理事实、未整理原话、交接后补充及 [`external-documents.ts`](../../../../packages/contracts/src/external-documents.ts) 透出的已识别资料摘要。[`previsit-import-dialog.tsx`](../../../../apps/web/src/features/outpatient/previsit-import-dialog.tsx) 在首次满足条件时仅自动弹窗一次，按七项白名单字段逐项核对来源并写入病历草稿；医生手工修改导入字段后撤回仍保留其修改，签署前后清晰区分患者自述与医生采信状态。[`monitoring.ts`](../../../../apps/server/src/modules/previsit/infra/monitoring.ts) 与 [`previsit-chat.tsx`](../../../../apps/web/src/shell/spaces/previsit-chat.tsx) 在 `/chat` 新增「预问诊」只读监控分类，复用 Context Inspector 展示调用快照（严格剥离隐藏推理标签、密钥与原图，未采集指标显式标注），并按角色、工作区、世代与责任医生隔离；监控存储写入异常不影响患者提交。[`previsit-service-models.tsx`](../../../../apps/web/src/features/settings/previsit-service-models.tsx) 提供 `intake`、`vision`、`stt`、`tts` 四类服务的独立 `inherit` / `custom` 配置（支持百炼业务空间 ID 或 `wss://` 语音端点与模型透传、整批校验通过后再原子写入加密凭据，缺主密钥 fail-closed 拒绝静默落内存）与 SSRF / `external-llm` 校验，凭据脱敏保存于服务端加密存储。

## Alternatives considered

把试诊会话写入正式 SQLite 任务表会混淆监控统计与历史交接清理，因此改为内存 LRU 槽位池并联动淘汰回调。让药盒识别或流式候选直接写入 `visitFacts` 会让未核实内容提前进入医生端和临床提示，因此保持候选中转、药盒确认卡片与医生采信门禁。为预问诊监控新建独立的调试页面会分裂可观测体验，因此复用 `/chat` 与既有 Context Inspector 并隐藏全部写与重置控件。

## Consequences

同一就诊的正式与独立试诊路径共享同一套多步问诊引擎、控件协议与输出守卫，旧 `previsit_intake` 与历史 `previsit_task` 记录继续经迁移和只读兼容路径可重开。预问诊监控与四类服务模型路由已显式排除出 CLI 与 Agent Grant 操作目录（`excludedHisRoutes`），避免向外部智能体暴露只读回放与模型配置写入口。真实大语言模型端到端耗时、并发压测以及真机微信 WebView / iOS Safari / Android WebView 的麦克风授权与音频恢复仍须单独实测；相关前置基线与会话取舍见[预问诊任务与交接](2026-12-17-previsit-task.md)、[就诊事实词表](2026-12-17-visit-facts.md)与[预问诊会话与事实批次](2026-12-18-previsit-agent.md)，相关接口合同见 [`previsit-monitor.ts`](../../../../packages/contracts/src/previsit-monitor.ts)。
