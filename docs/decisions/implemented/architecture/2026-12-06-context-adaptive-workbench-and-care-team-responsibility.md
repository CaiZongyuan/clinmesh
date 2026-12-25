# Agent Note: 门诊与住院工作面、请求级执业岗位与照护团队责任

Status: implemented

## Problem

同一账号可在多个页面使用不同岗位。若以最后一次切岗决定写入主体，管理员更正可能改变医生页面的执行身份；若将草稿永久绑定首位作者，转交后接诊人又无法安全续办。

## Decision

随访运营台与患者端的交互设计另见[随访工作台提案](../../proposed/architecture/2026-12-06-followup-workbench-patient-h5-and-visual-boundaries.md)。门诊与住院医生工作面共用[待签批变更](2026-12-06-unified-clinical-changeset-and-surface-projection.md)。[门诊](2026-12-10-outpatient-shared-single-track-editing.md)围绕本次接诊组织病历与开单，[住院](2026-12-11-inpatient-single-track-and-investigation-actions.md)围绕同次住院跨日保留逐条医嘱；右栏提示起草位置，不另设临床审批入口。

页面逐请求声明执业岗位，助手锁定对话创建时的委托岗位。岗位决定能做什么，[照护团队裁决](2026-12-09-care-team-access-judgment-and-fhir-scope.md)限定可处理的患者与事项。转交改变当前责任，接手人以本人身份处理，不能继承原作者签名或扩大处方权。

## Alternatives considered

整会话临时切岗会影响其他页面的并发请求；按科室开放全部写入混淆可见、可认领与个人责任。仅在界面隐藏按钮也无法限制列表总数和 FHIR 读取。

## Consequences

读写、认领与交接只读窗口共享[授权合同](../../../architecture/security-and-reliability.md)，客户端据此显示操作入口。跨页切岗无需中断已有对话，岗位停用后仍须拒绝调用。
