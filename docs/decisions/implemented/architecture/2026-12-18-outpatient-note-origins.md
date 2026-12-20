# Agent Note: 门诊病历起草与签署来源

Status: implemented

## Problem

同一字段可以经过多轮整理、医生修改和多次签署。变更组会被撤销、结转或重签，按提交次序还原来源会把后一次修改归给前一版文书。直接用后台输出更新正文也会覆盖医生已经核对的内容。

## Decision

[后台整理](../../../../apps/server/src/modules/agent-runtime/application/ambient-trigger-service.ts)通过 pi-durable 的独立结构化工具接收本轮输出。[运行表](../../../../apps/server/drizzle/0194_ambient-runs.sql)按工作区、纪元与病例区分触发原因、事实版本、输出、工具状态和失败原因。诊前输入取自就诊事实端口，报告引用绑定原文和版本。只有能回查原文的起草才进入变更组。

[变更组](../../../../packages/contracts/src/clinical-proposal.ts)将助手起草与医生正文分开存放。补句提交包含原文的完整值，按原文前缀定位可单独核对的新增部分。其余替代已有正文的建议需要医生明确处理。签署预演和批量确认共用这个判定。手改锁不会因为上次内容来自助手而失效。

诊断、检查、用药结论的中栏和右栏共用 [ClinicalChangesetController](../../../../apps/web/src/features/clinical-proposal/use-clinical-changeset.ts) 的查询结果。两处按病例、`groupId` 和 `draftId` 识别同一条 `agentDrafts` 建议，通过 `adoptMutation` 或 `dismissDraft` 提交操作，以服务端返回的新版变更组更新两处展示。加入待开清单只修改草稿，签发仍由医生完成。

[检验检查提案](../../../../apps/server/src/modules/clinical-proposal/application/investigation-proposal.ts)在写草稿前按类别校验行，检验指征编码必须属于所选目录项。通用检查的服务编号和自由文本指征不能证明这一关系。字段错误返回同一轮助手修正。旧的受阻建议保留原因，医生可单独忽略。批量加入时用 `groupId` 和 `draftIds` 指定合格项，未知编号使整次选择失败，避免部分采纳后误报成功。

[文书签署](../../../../apps/server/src/modules/outpatient/application/outpatient-clinical-document-service.ts)将组编号、字段路径、来源与未确认起草编号写入对应文书行。文书编号和版本由该行确定，[数据库约束](../../../../apps/server/drizzle/0193_signed-document-origins.sql)禁止后续覆盖来源。病例详情的每版已签病历通过 `originSnapshot` 返回该快照。

[诊疗回顾](../../../../apps/web/src/features/outpatient/encounter-review-entry.tsx)在接诊中和完诊病例共用一个入口。时间线取交接回执、当次采信记录、报告版本与病历签署等已保存的事件。病历变化按各版签署快照显示来源，缺失标为未知。助手工作记录按时间合并后台整理、对话和[建议运行](2026-12-18-outpatient-advice.md)，通过版本号关联建议与依据。回顾只读，采纳、重试与追问留在原工作区。

## Alternatives considered

打开回顾时重新请求诊疗建议会让新的输入改变回顾结果，进程内事件也无法跨重启恢复。仅保留变更组上的来源会使签署后的修改影响历史展示。独立维护两份建议的采纳标志，还需要处理刷新、撤销、失效和跨页签同步。

## Consequences

已有病历缺少历史快照时保留原记录，不按顺序推断来源。未确认起草不计入签署正文，缺少必填内容仍由原签署门禁拦截。[签署回归](../../../../apps/server/tests/w3-6a-changeset-preview-and-sign.test.ts)覆盖冲突、起草省略及修订前后来源隔离。 [回顾回归](../../../../apps/server/tests/outpatient-llm-advice.test.ts)在同一临时库重启服务后核对四个视图，验证读取期间模型调用为零。
