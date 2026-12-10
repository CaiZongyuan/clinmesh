# Agent Note: 患者付费类型来源与可选模块边界

Status: implemented

## Problem

[紧凑患者卡与悬浮问诊](../feature/2026-12-07-outpatient-floating-consultation-and-compact-queue.md)需要显示患者的社保／自费分类。门诊同时运行于 `sandbox` 与 `live`，收费模块可关闭，真实世界没有仿真模块的表。直接从门诊读取合成档案或把未知值默认为自费，会破坏模块边界并把缺失信息展示成临床事实。

## Decision

付费类型由临床 `Patient` 扩展与已启用收费模块的参保端口提供，读取优先级及未知值省略规则归[门诊业务合同](../../../architecture/outpatient-workflows.md#患者卡付费类型)拥有。门诊查询保持数据库分页与批量 FHIR 读取，不引入组合层或仿真表查询。

合成患者创建通过门诊定义、仿真模块实现的 `OutpatientSimulationPort.materializeSyntheticPatient` 完成。仿真模块在创建 Patient 的同一事务内分类档案中的 `insuranceDisplay`、写入付费类型扩展并记录物化关系。门诊、住院与 Epoch 重放都经此端口，扩展无需创建后的第二次资源更新，不改变初始版本与回执。仿真模块仅在 `sandbox` 装配，`live` 的扩展由医院系统入站提供。

## Alternatives considered

- **在门诊读取仿真档案作为查询回退**：依赖其他模块的内部表，且在 `live` 无表、模块关闭时无法成立。
- **未知值默认自费**：将未收到信息等同于已确认自费，使真实世界与无收费切片显示错误标签。
- **物化后另写扩展**：需要额外资源版本与回执协调，且容易漏掉住院与重放路径；统一物化端口在首版 Patient 中完成写入。

## Consequences

患者卡在缺少付费信息时不显示标签，原本没有扩展的资源也无需回填默认值。收费模块停用时仍可依据 Patient 扩展显示已知信息，门诊不调用停用的收费端口。验证覆盖无信息散客、合成患者扩展与队列分类、收费端口停用，以及患者卡未知值隐藏；模块与表所有权由边界门禁守卫。
