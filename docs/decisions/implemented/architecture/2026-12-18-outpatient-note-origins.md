# Agent Note: 门诊病历起草与签署来源

Status: implemented

## Problem

同一字段可以经过多轮整理、医生修改和多次签署。变更组会被撤销、结转或重签，按提交次序还原来源会把后一次修改归给前一版文书。直接用后台输出更新正文也会覆盖医生已经核对的内容。

## Decision

[后台整理](../../../../apps/server/src/modules/agent-runtime/application/ambient-trigger-service.ts)通过 pi-durable 的独立结构化工具接收本轮输出。[运行表](../../../../apps/server/drizzle/0194_ambient-runs.sql)按工作区、纪元与病例区分触发原因、事实版本、输出、工具状态和失败原因。诊前输入取自就诊事实端口，报告引用绑定原文和版本。只有能回查原文的起草才进入变更组。读取工作记录只读取已保存的建议版本。

[变更组](../../../../packages/contracts/src/clinical-proposal.ts)将助手起草与医生正文分开存放。补句提交包含原文的完整值，按原文前缀定位可单独核对的新增部分。其余替代已有正文的建议需要医生明确处理。签署预演和批量确认共用这个判定。手改锁不会因为上次内容来自助手而失效。

诊断、检查、用药结论的中栏和右栏共用 [ClinicalChangesetController](../../../../apps/web/src/features/clinical-proposal/use-clinical-changeset.ts) 的查询结果。两处按病例、`groupId` 和 `draftId` 识别同一条 `agentDrafts` 建议，通过 `adoptMutation` 或 `dismissDraft` 提交操作，以服务端返回的新版变更组更新两处展示。加入待开清单只修改草稿，签发仍由医生完成。

[文书签署](../../../../apps/server/src/modules/outpatient/application/outpatient-clinical-document-service.ts)将组编号、字段路径、来源与未确认起草编号写入对应文书行。文书编号和版本由该行确定，[数据库约束](../../../../apps/server/drizzle/0193_signed-document-origins.sql)禁止后续覆盖来源。病例详情的每版已签病历通过 `originSnapshot` 返回该快照。

## Alternatives considered

仅保留变更组上的来源会使签署后的修改影响历史展示。独立维护两份建议的采纳标志，还需要处理刷新、撤销、失效和跨页签同步。

## Consequences

已有病历缺少历史快照时保留原记录，不按顺序推断来源。未确认起草不计入签署正文，缺少必填内容仍由原签署门禁拦截。[签署回归](../../../../apps/server/tests/w3-6a-changeset-preview-and-sign.test.ts)覆盖冲突、起草省略及修订前后来源隔离。
