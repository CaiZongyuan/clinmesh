# Agent Note: SQLite 增长按持久页分配计量

Status: implemented

## Problem

主文件加 WAL/SHM 的大小差会把初始化页在自动 checkpoint 时刷回主文件的扩展算入当前工作负载；保留的 WAL 容量也会掩盖新页。迁移只需改变初始化帧位置，就能使相同写入随机超限。本决策取代[性能合同决策](2026-08-28-sqlite-performance-contract.md)中的物理文件求和及局部 checkpoint 采样，保留其余门禁取舍。

## Decision

所有 profile 按已提交的 `page_count × page_size` 采样持久分配，包含 freelist：空闲页仍占持久空间，复用它们不产生分配增长。该值等于完整 checkpoint 后的主文件长度，无需移动 WAL 页或改变自动 checkpoint 时机。

独立只读连接用一条查询读取页数与页大小，关闭连接后返回经 schema 校验的字节数。采样位于工作负载计时外，连接没有 SQL observer，不改变语句、查询、事务耗时或吞吐预算。结果版本为 `2`，字段语义由[测试策略](../../../TESTING.md#性能合同)拥有；预算结构与数值不变。

## Alternatives considered

**两端 TRUNCATE checkpoint。** 可以归一化主文件，但会改变实际刷盘时机，并要求所有连接释放读事务。只读页分配采样可覆盖只读参考库与并发 profile，且不引入 checkpoint 成败分支。

**扣除 freelist。** 衡量有效占用而非持久分配，删除行会表现为磁盘缩小，随后复用又被计作增长，因此不采用。

**提高预算或调整自动 checkpoint 阈值。** 都不能纠正归因，还可能掩盖真实存储放大。

## Consequences

门禁不衡量 WAL/SHM 峰值或写放大。真实超预算分配仍失败；回归用真实 WAL 文件验证自动 checkpoint、采样只读、空闲页复用及超预算拒绝。版本 1 的结果不能与版本 2 的绝对存储值直接混用。
