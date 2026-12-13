# Agent Note: 随访工作项以业务时钟到期生成、首次人工交付启窗与确定性分档为边界

Status: implemented

## Problem

照护计划签批生效后，跨日随访任务需要按业务时钟幂等生成，并兼容模型未配置／零额度与未接外部通知端口的默认部署。若在生成或展示入口时即推定已触达并启动回复倒计时，会把尚未交付的任务误判为患者失联；若允许面对面随访自动完成或让患者回复直接进入临床评分，则会破坏临床安全红线。

## Decision

`longitudinal-care` 新增权威 `STRICT` 表 `care_work_item`，通过 `BusinessClock.registerDueScanner` 按生效计划的 `effectiveAt + candidateTimepoints[i].offsetDays` 分页扫描并由 `system:followup` 单项事务幂等生成确定性结构化随访卡工作项，且将未终结工作项纳入 `hasOpenWork` 探针。默认未接外部通知端口时生成为 `pending-contact`，仅当有权人类经 `longitudinal.work-item.record-contact` 登记实际通知与入口交付后才按首次交付业务时间写入 `delivered_at` 与 `reply_deadline_at`，重放与后续联系均不续期。面对面工作项由表级 `CHECK` 约束与命令校验共同拒绝自动完成（`422 WORK_ITEM_IN_PERSON_REQUIRED`）。患者回复通过同模块进程内端口 `CARE_WORK_ITEM_PORT` 在同事务登记 `clinmesh-followup-reply` 待采信事实并按 `abnormalityRules` 确定性分档，命中 `urgent-red-flag` 不受安静时段限制立即返回就医指引并升级。详见[随访工作项与交付计时](../../../architecture/examinations-and-reports.md#随访工作项与交付计时)。

## Alternatives considered

若在照护计划签批时一次性展开全部未来工作项，计划后续修订或患者死亡后需要批量清理未到期行且破坏按业务时钟推进的分批背压。若把外部通知端口未连接时的到期任务标为 `dispatched` 或在生成时计算 `reply_deadline_at`，会混淆人工待联系与患者失联逾期。若由模型负责红旗分档，则零额度或离线环境无法保证急诊指引确定性触发。

## Consequences

`care_work_item` 以稳定键保证跨日快进、重启重放与 Epoch 切换下的幂等与隔离，并纳入新库、升级与备份恢复三条路径的 `canonicalStateHash`。新增 `clinmesh-followup` CLI Skill 与 `LONGITUDINAL_SCOPE_LOOKUP_PORT` 分别守卫命令契约与助手只读作用域；跨计划 48 小时合并、失联逾期扫描、抽检与外部渠道自动外发继续留给后续切片。
