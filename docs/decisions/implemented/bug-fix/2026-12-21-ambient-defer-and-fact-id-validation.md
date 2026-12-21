# Agent Note: 后台整理按医生内容暂缓与问诊事实引用前置校验

Status: implemented

## Problem

门诊医生接诊后，右栏诊疗建议以内置助手身份向 `diagnosis-set`、`investigation-batch` 等非 `clinical-note` 草稿组写入仅含 `agentDrafts`、医生内容层 `payload` 为空的建议。后台整理（`AmbientTriggerService.#executeRun` 内的 `shouldDeferProposal`）原先将任意非 `clinical-note` 的 `draft` 草稿组都视为“医生正在编辑诊断或医嘱草稿”，导致只要右栏存在一条未处理建议，问诊中的后台病历整理就被全部暂缓。

同时，诊中逐轮补抽事实（`collectConsultationFacts`）传给 `completeJson` 的 `validate` 只检查 JSON 结构，不校验修订变更引用的 `factId` 是否存在于本轮 `visitFacts` 或是否在同一次输出内重复，且 `maxAttempts` 固定为 `1`。模型一旦把新内容误标为更正并引用不存在或重复的 `factId`，错误会穿透模型边界进入 `visit-facts.ts` 写入阶段并抛出“更正目标不存在或重复”的命令冲突，导致整轮后台整理失败且未产出病历建议。

## Decision

1. **按医生内容层判定暂缓**：`AmbientTriggerService.#executeRun` 内的 `shouldDeferProposal` 复用 `@clinmesh/contracts/clinical-proposal` 的 `hasDraftClinicianContent(group.groupKind, group.payload)`，仅当非 `clinical-note` 的 `draft` 草稿组医生内容层非空时才暂缓自动后台写入；只含助手建议、医生未动过的草稿组不阻塞后台整理。签批预演暂缓（`lastPreviewRev === rev && lastPreviewAt !== null`）与 `manual-retry` 豁免保持不变。
2. **在模型输出边界前置校验 `factId` 并复用一次格式修复**：`collectConsultationFacts` 按本轮传入模型的 `visitFacts.facts` 构造 `knownFactIds`，在同一输出 schema 上通过 `superRefine` 检查所有修订变更引用的 `factId` 均存在于 `knownFactIds` 且同一输出内不重复；同一 schema 同时用于 `completeJson` 的 `validate` 与返回后的解析，并将 `maxAttempts` 从 `1` 放宽到 `2`，复用 `OpenAIChatCompletionsClient` 既有的单次格式修复（`format-repair`）。提示词文本保持不变。

## Alternatives considered

- **按提案 `actorId` 或 `agentDrafts` 排除暂缓**：即便草稿组最初由助手提出，只要医生随后往该组写入了诊断或医嘱（`payload` 非空），仍必须暂缓以免干扰签批；按 `actorId` 判定会漏判这类情况，且与界面空草稿判定分叉。直接复用 `hasDraftClinicianContent` 可与草稿层语义保持单一真相源。
- **在写入阶段将不存在的 `factId` 改写为新增事实（`factId: null`）**：服务端无法证明模型原意是新增还是修订哪条既有事实，自动改写会制造重复事实或丢失修订链。
- **在写入阶段吞掉“更正目标不存在或重复”的命令冲突并跳过该轮**：会掩盖模型输出质量问题，并容易与真实并发版本冲突混淆。前置校验加单次格式修复将错误拦在写入之前，也不弱化 `visit-facts.ts` 的事务不变量。

## Consequences

- 右栏存在仅含助手建议的诊断或检查草稿时，问诊中的后台病历整理继续写入 `clinical-note` 建议；医生一旦在非 `clinical-note` 草稿组产生实际内容或处于签批预演态，后台整理仍照常暂缓且不推进修订号。
- 问诊事实抽取遇到不存在或重复的 `factId` 时，不合格输出不会写入 `visit_fact_snapshot`，而是触发最多一次 `format-repair` 重试；修复合格则正常写入并继续后台整理，修复后仍不合格时提供方抛出 `AI_RESPONSE_INVALID`，经持久结构化回合封装后后台整理运行记录为失败（`结构化任务工具执行中断`）并保持快照不变。现有格式修复只切换严格输出模式（`tools`/提示词模式）重试，不把 `factId` 校验失败原因回传给模型；若模型因推理错误引用编号，单次修复仍可能失败。每次触发格式修复（无论成败）都会多计入一次模型请求（计入模型用量账本）；即便测试或替代实现绕过 `OpenAIChatCompletionsClient` 的 `validate`，解析阶段复用同一 schema 仍阻止错误引用进入写入事务。
