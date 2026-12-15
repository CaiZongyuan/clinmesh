# Agent Note: 隔离诊前助手与诊中病历补充

Status: implemented

## Problem

患者希望一次说明多个情况并随时更正。医生需要可追溯的摘要和补问线索，尤其需要区分患者自述、原件、已采信事实和医生手改内容。

## Decision

[原答与待采信事实](2026-12-13-previsit-intake.md)继续按同次会话逐轮持久化。[受限诊前助手](../../../../apps/server/src/modules/outpatient/application/previsit-question.ts)按当前轮次直接通过受计量的 `completeJson` Provider 生成结构化追问，无职工工具或人设上下文，禁重试并设置请求截止时间。当前危险信号先处理，模型输出须有逐字原话，追问与交互控件由受控合同限制。患者通道不读取专病包或职工工具。

[诊中整理](../../../../apps/web/src/features/outpatient/consultation-record.tsx)只处理医生问题后的完整患者回答，保留来源和原答。医生可暂停、撤销和核对。医生编辑的病史不允许自动改写。诊断、检验和功能检查仍须由医生将建议加入草稿再核对签署，临床责任和报告复核见[同次门诊决策](2026-12-14-same-visit-review.md)。

[患者代理](../../../../apps/server/src/modules/agent-runtime/application/consultation-dialogue-service.ts)只从文本轮次读取对话。检验卡由系统自动插入，即使标注患者一侧也无法证明本人已读。向模型提供整份报告会让患者在医生告知前复述数值，还会把报告修订误当成患者更正。保留采血经历，已告知结果沿用实际对话。

## Alternatives considered

逐项问卷容易重复追问。自由生成整份病历难以区分已问、未问和否认，也可能覆盖医生修订。复用职工助手会话会扩大患者通道权限。单独保存第二份长期模型对话会引入回放与撤回的一致性问题。

## Consequences

降级时患者仍能报告事实并提前结束。受控词表以外的问句会退回规则提示。未签署的整理视图随当前患者工作面存在，原话由既有问诊记录持久化。医生须核实来源与结论。合成模型验证应用合同，不能代表真实模型理解能力。
