# Agent Note: 门诊建议按就诊事实版本生成

Status: implemented

## Problem

旧入口必须同时具备指定号别和预问诊主诉。没有预问诊的患者即使已有诊中回答或医生手写主诉，也无法得到建议。模型失败时新增摘要版本还会覆盖医生刚读过的建议。

## Decision

[诊中问答](../../../../apps/server/src/modules/agent-runtime/application/consultation-facts.ts)通过 pi-durable 将模型提取的事实交给就诊事实端口。端口按当前病例的会话和轮次核对患者原话，以轮次编号去重。交接区、病历起草与建议读取同一份现行事实。建议同时读取医生已保存的主诉、报告与已采信外院证据。

[建议生成](../../../../apps/server/src/modules/cds/application/outpatient-advice-generator.ts)按输入摘要合并同病例的并发请求。通用层只输出判断、补问和缺失项。专病层的模型从[已启用包的候选](../../../../apps/server/src/modules/cds/application/outpatient-advice-candidates.ts)选择编号，应用从原条目还原显示名、出处和提案内容。两栏的采纳与忽略共用变更组，签发仍由医生完成。

[运行记录](../../../../apps/server/drizzle/0195_advice-runs.sql)按工作区、纪元和病例关联触发原因、输入事实版本、状态和失败原因。成功时用修订号关联不可变的输出快照。晚到的旧运行不得覆盖新版。重复读取失败的同一输入不会再次推理，显式重试或输入变化才发起新运行。诊疗回顾只读已落盘的快照。

## Alternatives considered

直接读取各会话文本会绕过主体与更正历史。将运行失败写成正常修订会丢失最近一次可用的判断。

## Consequences

旧快照仍可回顾。新条目可以没有预问诊或专病包。模型不可用时保留最近一次成功版本，首次失败显示重试。手写病历、开单与完诊均不依赖建议成功。
