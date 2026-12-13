# Agent Note: 照护计划以签批事务为生效边界

Status: implemented

## Problem

门诊和无当前就诊的患者均可制定随访计划。患者入组会变化，同一患者的不同就诊也可能采用不同版本。仅凭患者可读权限或当前启用包无法还原签批依据。

## Decision

`clinical-proposal` 持有变更、预演摘要和回执。`longitudinal-care` 提供 `PLAN_ACTION_PORT`，按来源责任和精确声明逐项校验，在调用方事务内建立计划、不可变首版、主体采用、团队和 FHIR 投影。每份生效计划另有独立的待签批变更。详见[首次签批合同](../../../architecture/examinations-and-reports.md#照护计划首次签批)。

## Alternatives considered

逐计划提交会在后续计划失败时留下部分生效结果。复用患者入组作为版本指针会让退出改变既往计划。共用患者列表权限会漏掉签批医生已交给其他主诊的计划。

## Consequences

退出预览与提交均使用无分页的完整集合，再逐计划核验管理权。普通查询按当前计划权限过滤。计划内容和来源声明版本独立保存，退出后仍能还原签批内容。
