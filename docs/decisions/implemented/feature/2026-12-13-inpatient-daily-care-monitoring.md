# Agent Note: 住院每日照料与健康监测（MEWS / 出入量 / 血糖 / 班次交班）

Status: implemented

## Problem

住院工作台此前聚焦于建档分床、医嘱、检查检验、手术/PCI、出院与病案归档，缺少面向查房与护理交班的每日照料状态与连续健康监测视图：`inpatient_vital_signs` 虽已支持按修订号落库生命体征，但前端无体温单/趋势图与录入入口，也缺少 24h 出入量平衡、床旁指尖血糖（POCT）、护理级别/饮食/活动/皮肤/穿刺伤口观察以及 SBAR 班次交班动态。住院医生点开在院患者时无法一眼掌握患者近 24–72 小时病情变化与护理照料情况。

## Decision

1. **后端归属与存储（迁移 `0135_inpatient-daily-care-monitoring.sql`）**：
   - 保持 `inpatient_vital_signs` 表结构与 `inpatient.vital-signs.record` v3 向后兼容，在 `vital_json` 中追加可选字段 `consciousness`（AVPU）、`oxygenSupport`、`painNrs`、`shiftCode`、`note`，并在输入支持可选受限 `measuredAt`（不得晚于当前虚拟时间或早于 30 天前）。
   - 新增三张严格模式（`STRICT`）且归属 `inpatient` 模块的表：`inpatient_fluid_io_entry`、`inpatient_glucose_reading`、`inpatient_daily_care_entry`，统一通过 `InpatientMonitoringService` 与共享 `CommandExecutor` 写入（校验 `ward-nurse` / `inpatient-doctor` 岗位、病区归属、在床状态、非归档、`Encounter` 预期版本与幂等键），其中出入量与床旁血糖同步创建 FHIR R5 `Observation`（LOINC `9104-1` / `9188-5` / `9187-7` / `14743-9`）与 `Provenance`。
   - 保持数据结构通用化（穿刺/伤口部位为通用结构 `punctureSite`），不在源码中硬编码任何特定专病包 ID。
2. **纯函数临床算子（`@clinmesh/core/inpatient-monitoring`）**：
   - 实现国内公立医院通用的五参数确定性 **MEWS**（收缩压、心率、呼吸、体温、AVPU 意识，含单项 3 分危急升级规则）、上海自然日 24h 出入量汇总与少尿/容量失衡预警、8 时段床旁血糖阈值分级与综合床旁关注标签派生，供 `apps/server` 与 `apps/web`（表单实时预览）共同消费，零模型调用。
3. **前端体验、角色边界与默认落点**：
   - 在 `inpatientStageSchema` 与住院页签中新增顶层阶段 `monitoring`（`照料与监测`），并在患者头部增加持久监测锚点条（护理级别、MEWS、24h 净平衡、关注标签）。
   - 住院医生（`inpatient-doctor`）打开在床未归档患者时默认落点于 `照料与监测`，其余页签待办角标继续实时展示；保持演示主任医师账号岗位边界不变（不向其追加 `ward-nurse`），医生可查房总览并记录体征与查房/照料观察，病区护士具备完整照料监测录入权限；离床或归档后只读。
   - 住院助手宏 `macro_inpatient_briefing` 并行聚合 `inpatient.monitoring.read` 精简摘要；Preview 住院演示病例同步预置多班次体征（保留最新心率 51 次/分以维持既有 β 受体阻滞剂预筛不变量）、围术期水化出入量、血糖与两班次 SBAR 护理交班。

## Alternatives considered

- **采用英国 NEWS2 六参数评分替代 MEWS**：虽在氧疗分层上更细，但国内三甲医院常规病房护理单普遍采用五参数 MEWS，且临床沟通成本更低；血氧 `SpO2` 与吸氧方式通过独立体征列及床旁关注标签清晰展示，兼顾直观性与兼容性。
- **为主任医师演示账号追加 `ward-nurse` 岗位**：会破坏医护职责分离与岗位隔离测试前提，因此改为独立护士账号配合 Preview 预置记录，同时允许医生直接录入体征与查房/照料观察。
- **将全部照料与监测数据折叠进 `诊断医嘱` 页签**：会使医生查房最先关注的连续体征曲线与护理交班被淹没在医嘱列表中，因此独立设立 `照料与监测` 一级页签并将其设为住院医生在院默认视图。

## Consequences

- `hisOperationCatalog` 新增 4 项 `clinmesh-inpatient` 操作（`inpatient.monitoring.read`、`inpatient.fluid-io.record`、`inpatient.glucose.record`、`inpatient.daily-care.record`），后 3 项作为受审计床旁观测纳入非草稿自主写白名单，同步更新 `apps/cli/skills/clinmesh-inpatient/SKILL.md` 与 CLI 漂移测试。
- 住院医生前端工作台的默认页签由待办驱动调整为在床未归档患者优先进入 `照料与监测`，同步更新相关前端单元测试断言。
- 后续可扩展 Phase 2 护理专科量表（Morse 跌倒、Braden 压疮、Padua/Caprini VTE）、按护理级别自动生成班次监测待办与超时漏测提醒。
