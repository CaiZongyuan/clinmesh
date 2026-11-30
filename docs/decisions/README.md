# Agent Notes

Agent Note 记录影响代码库的提案或决策，保存代码和当前文档难以表达的动机、真实替代方案、后果和验证要求。

## 路径

```text
docs/decisions/{lifecycle}/{class}/yyyy-mm-dd-topic.md
```

生命周期：

- `proposed`：尚未完成的提案。
- `implemented`：当前已经交付的决策；路径、符号和机制随实现更新，但不改写原决策。
- `rejected`：未采用且仍能防止合理误判的方案；失去价值时删除。

分类是 `feature`、`bug-fix`、`simplification`、`architecture`、`process`、`testing`。新增分类必须同步修改 `scripts/agent-note-tree.ts`。

## 何时写

非平凡变更必须新增或更新 Agent Note，包括：

- 跨文件或跨包架构与依赖方向。
- 公开 interface、协议、配置、持久化或 wire format。
- Agent 工作流、文档发布或测试策略。
- 有真实替代方案且未来维护者可能重新讨论的取舍。

局部重命名、格式化、依赖锁更新或不改变行为的机械修改不需要 Note。一个决策只有一份 owner；新 Note 创建前搜索相同决策、机制或 rejected alternative，完整取代时在新旧记录中交叉链接，部分取代时保留仍然有效的 owner 和双向说明。

ClinMesh 没有 archived lifecycle。Implemented Note 在其独有 rationale、negative guarantee、durable semantics 或 reintroduction condition 仍能指导未来决策时保留；Rejected Note 只在仍能阻止合理且有诱惑力的误判时保留，否则修复入站链接后删除。

## 文件格式

完整的 proposed、implemented 与 rejected 写作结构见 [Agent Note 模板](../templates/agent-note.md)。模板首部使用 `# Agent Note: <title>`、空行和匹配生命周期的 `Status`；正文从 `## Problem` 开始并包含 `## Alternatives considered`。格式约束由 `scripts/verify-agent-note-format.ts` 校验。

Implemented Note 描述当前已交付现实，不保留 migration plan、验收任务清单或评审过程。改变原决策时创建新 Note；不要把旧 Note 改写成相反结论。

运行 `pnpm verify:agent-notes` 检查路径、状态和章节。

## 当前核心审批与能力决策

- [Clinician Assistant 双轨高危审批与单一 Clinical Risk Tier 真源](implemented/architecture/2026-11-30-clinician-assistant-approval-and-risk-tier.md)：确立 `hisOperationCatalog`（`risk: 'high-risk-write'`）为全系统唯一 `Clinical Risk Tier` 真源，收敛前端 `@ui-sdk/react`（感知/导航/草稿预填/`data-agent-confirm` 硬拦截）与后端 `pi-durable` Park + Signal 确认卡片的双轨边界；对应产品运行合同见[Agent 操作与审批能力合同](../agent-capabilities.md)。
- [`pi-durable` SQLite 独立 WAL 连接隔离、鉴权恢复与批量提交容错](implemented/architecture/2026-11-30-pi-durable-sqlite-isolation-and-recovery.md)：文件型 WAL 下 `BetterSqliteAdapter` 以独立连接同库挂载 `pi_*` 表并禁止生产 `:memory:`，补齐唤醒鉴权刷新、`AGENT_AUTH_CONTEXT_EXPIRED` 结构化恢复、确定性幂等键及批量临床提交前置失败短路 `encounter.complete`；对应存储合同见[存储与事务](../architecture/storage.md#96-sqlite-事务)。
