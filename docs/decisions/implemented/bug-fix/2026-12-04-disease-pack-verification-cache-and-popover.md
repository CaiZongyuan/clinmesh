# Agent Note: 指南锚点分层缓存与专病包弹层非阻塞同步

Status: implemented

## Problem

临床工作台在 `CLINMESH_GUIDELINE_DEPLOYMENT_POLICY=internal-testing` 下启停专病包或忽略临床提示卡时存在多重叠加缺陷：

1. `ClinicalPromptCardService` 与 `KnowledgeSemanticService` 逐条无缓存调用 `GuidelineCorpus.readReferences`，且每次调用都扫描全库 `guideline_source`、计算未使用的段落计数子查询与 UDF，并对同一文档重复读取段落及多次计算 SHA-256 摘要，造成单次 `clinical-prompts` 耗时 5–14 秒、启停联动串行阻塞 Node 主线程 15–25 秒。
2. 前端 `useToggleDiseasePack` 与 `useDismissClinicalPrompt` 在 `onSuccess` 中直接返回 `invalidateQueries` Promise，使按钮与子表单阻塞等待慢查询完成；同时未波及刷新主工作区独立前缀下的 `clinical-scores` 与 `guideline-topics`，住院工作台头部亦缺失 `DiseasePackPopover` 入口。
3. `DiseasePackRuntimeEntry` 未透出医生已落库的覆盖说明 `note`，弹层在手动启用后留空「为什么启用」列表、无法通过 `overrideMode: 'auto'` 撤回手动覆盖，且外层容器滚动直接关闭弹层导致聚焦备注框闪关。

## Decision

1. **两层严格隔离的指南校验缓存**：
   - **SQLite 层（`GuidelineCorpus`）**：按 `PRAGMA data_version` 与 `total_changes()` 组合版本键缓存只读来源目录、单遍完整性校验结果与按物理页前缀过滤的段落集合；任何同连接或跨连接写入、限制、撤回或篡改都会立即变更版本键并清空缓存。写路径仍直接读取实时库行。
   - **应用服务层（`createRequestScopedPassageVerifier`）**：`ClinicalPromptCardService` 与 `KnowledgeSemanticService` 仅在**单次请求生命周期内**按 `(population, sourceId, version, sha256, page)` 去重调用 `guidelines.readReferences`，严禁跨请求缓存应用层判定，从而既消除同请求内跨阶段重复校验，又确保不写 SQLite 的内存态指南撤回代理（如演示版撤回演练）在下一次请求立即生效。
2. **契约与前端非阻塞写后同步**：
   - `DiseasePackRuntimeEntry` 新增向后兼容的可选字段 `manualOverrideNote`（仍不暴露操作人与时间），无说明时省略。
   - `useToggleDiseasePack` 与 `useDismissClinicalPrompt` 成功后先原地回写对应缓存（`packs` / `prompts`）并立刻解除 `isPending` 与收起表单，再后台非阻塞失效 `['disease-pack', scope, kind, id]` 及主工作区 `clinical-scores`、`guideline-topics` 查询；门诊 `refreshCaseById` 与住院 `refresh` 通过不依赖 `scope` 形态的 `invalidateDiseasePackSubjectQueries` 非阻塞联动刷新。
3. **弹层锚点跟随与住院三岗位接入**：
   - `DiseasePackPopover` 手动启用时仅展示紧凑「手动」标签，仅在 `matchedTriggers` 非空时展示「为什么启用」，仅在存在 `manualOverrideNote` 时展示说明；对手动启用/手动关闭均提供「恢复自动（`overrideMode: 'auto'`）」，`exited` 保留「重新启用（`overrideMode: 'enabled'`）」。
   - `useAnchoredPopover` 在外层容器滚动与窗口缩放时实时重算按钮锚点位置使弹层跟随移动，仅在触发按钮滚出视口或滚动容器可视区时自动关闭，并在从打开转为关闭时重置临时表单与错误态。
   - `InpatientPatientWorkspace` 在患者头部下方 `clinmesh-inpatient-head-alerts` 挂载 `DiseasePackPopover` 并接入阶段切换重取：`inpatient-doctor`、`ward-nurse`、`medical-records` 均可见，严格对齐后端 `assertAdmitted` 仅允许住院医生在 `status === 'admitted' && recordStatus !== 'archived'` 时可写，其余状态及护士/病案为只读。

## Alternatives considered

1. **在 `ClinicalPromptCardService` 层做跨请求 LRU 缓存**：虽可进一步减少跨请求调用，但会绕过不写 SQLite 的内存代理（如治理演示的指南模拟撤回）并引入跨层失效复杂度；分层将持久化库缓存留在 `GuidelineCorpus`、应用层仅做请求级去重更安全。
2. **放宽住院 `toggleInpatientPack` 后端限制以允许非在院状态写操作**：会打破住院临床命令仅在 `admitted` 态写入的一致边界；改为前端 `canWrite` 严格对齐后端 `status === 'admitted' && recordStatus !== 'archived'`。
3. **关闭外层滚动监听而不重算定位**：可避免聚焦输入框闪关，但用户真正滚动页面时 `fixed` 弹层会与按钮脱节漂浮；改为跟随锚点重算位置并在按钮滚出可视区时关闭。

## Consequences

- `GuidelineCorpus.readReferences` 与 `search` 消除热路径全库段落计数扫描与重复全文档哈希，且所有完整性、人群隔离与撤回限制语义保持不变。
- `DiseasePackRuntimeEntry` 的 `manualOverrideNote` 为可选字段，完全向后兼容历史持久回执。
- 门诊与住院专病包入口在交互、只读权限和缓存刷新范围上保持一致，同时避免前端写操作阻塞于慢查询重拉。
