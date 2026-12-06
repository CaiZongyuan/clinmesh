# Agent Note: 可组合纵向模块运行切片、全量迁移基线与开源三层资产隔离边界

Status: proposed

## Problem

ClinMesh 正在演进下一代医院智能体系统（`Preview` 版本），用于院内试点验证并计划开源发布。完整产品生命周期包含三步：先以完整产品样板支撑试点科室体验与需求聚焦，再在试点确定首个落地场景（如检查结果闭环、智能随访或单专科接诊协作）后解耦对接医院既有 HIS／LIS／EMR，最终清理实验代码后开源发布。

现行架构与资产边界存在三项直接阻碍上述三步走路线的结构性耦合：

1. **核心模块常驻锁死与业务状态机硬耦合**：[模块化单体边界与包加载决策](../../implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)将业务领域模块锁定为常驻开启，启动入口集中实例化全院服务，且门诊／医技流程硬绑内置挂号、收费与药房状态；若按医院复制源码物理分叉建仓，第二家医院起即退化为无法共享上游演进的定制外包。
2. **受控离线资料强绑阻塞开源开箱体验**：专病包校验、启动脚本与医院基线配置耦合受版权或分发限制的指南原文库、DRG 分组参数或全量参考字典，外部体验者在未获取受控数据包时无法零报错跑通核心闭环。
3. **非核心实验组件拖慢主干与维护面**：历史引入的重型外部富编辑器（`@open-artifact`）、内嵌脚本沙箱（`pi-codemode`）及遗留提案表增加了构建体积、攻击面与开源清理成本。

### 与既有决策的演进及取代关系

- 部分更新[模块化单体边界与包加载决策](../../implemented/architecture/2026-12-01-modular-monolith-boundaries-and-package-loading.md)（解除“领域模块锁定常驻开启”限制以支持专科轻量切片，并以 L0 同事务钩子替代零订阅 `DomainEventBus`）；
- 计划完整取代[Open Artifact 集成决策](../../implemented/architecture/2026-11-30-open-artifact-harness-integration.md)（清退 `@open-artifact` 重型依赖，仅保留轻量原生展示产物）；
- 衔接[后端操作面投影与渐进引导提案](./2026-11-28-backend-operation-projections-and-progressive-guidance.md)的目录收口规则；在对应实施 PR 合入前，上述 `implemented` 决策仍为当前已交付合同。

## Proposal

1. **「全量 SQLite 迁移基线 + 按能力切片启停模块与窄端口挂载」交付模型**：
   - **正交装配与世界锁定不变量**：演进 `ModuleHost` 为唯一组合根（保留 `createClinMeshRuntime` 薄兼容门面），按 `register → link → start` 三阶段装配，Outbox 消费与定时扫描只在全部模块连接完成后的 `start` 阶段开启；升级运行装配为 `capabilityScope ('full-hospital' | 'specialist-lite') × worldMode ('sandbox' | 'live') × capabilityBindings`；`workspace` 表建库锁定不可变 `world_mode`，启动时与配置不一致立即物理拒绝启动（不进 `safeMode`），杜绝合成病例与真实患者混库。
   - **保持统一线性迁移基线**：不手撕现行连续 SQL 迁移链、共享 `fhir_resource`／`fhir_history` 表与跨表外键（未启用模块的空表在 SQLite 中仅占可忽略的元数据页成本）；是否引入按模块命名空间物理分表仅留作后续专题可选评估。
   - **跨模块外键棘轮门禁**：新增迁移中的外键只允许指向 L0 内核与 L1 常驻基础层（`identity`、`hospital-catalog`、`data-governance`）的表；现存指向其他业务模块表的跨模块外键（以回放全部迁移后的现行 schema 计，基线 59 条约束）登记为只减不增的存量白名单，历史迁移不改写；`clinical_request_context` 迁入内核后保留指向门诊与住院主体的外键，作为显式登记的例外。
   - **业务时钟状态归内核**：`scenario_epoch_state` 被 L1 目录表（门诊号别、诊断目录、手术目录）外键引用，随 `BusinessClock` 收编改由 `kernel` 持有并负责按 `Epoch` 播种；该表自身对场景定义的外键在 `live` 世界中如何满足，随切片落地另行决定，以使关闭 `case-simulation` 的 `live` 切片在 SQL 层可以成立。
   - **关闭模块的四条运行安全规则**：
     1. **所有权骨架合法写入**：关闭内置收费／药房／住院界面与路由不等于禁止写入已启用模块自有的非空骨架列（如门诊 `DirectIntake` 仍写入 `outpatient` 自有的挂号与分诊行，收费阻塞改由 `PaymentGatePolicy` 绕过）；
     2. **Outbox 缺失消费者显式策略**：当下游订阅模块关闭时，Outbox 事件须按声明策略路由至外部端口或显式确认忽略，严禁无限滞留重试；
     3. **空表绝不等同于临床阴性**：只读适配器遇到已关闭业务模块时，必须切往外部窄端口读取或显式返回“未知／由外部系统持有”，严禁因本地药房／医嘱表为空而向医生或总账误报“患者无在用药”；
     4. **攻击面同步收缩**：随切片关闭的模块同步从 `hisOperationCatalog` 可调用集、Agent 工具面、CLI 与 `/fhir/R5/*` 可读资源白名单中隐藏。
2. **锁定开源核心、受控参考与部署方私有三层物理资产边界**：
   - **开源核心层（入代码仓）**：完整内核、业务模块、工作台、示范专病包与 `2+1` 纯合成黄金案例组合；硬性要求缺失受控指南原文库、OpenDRG 参数与全量参考字典时，通过“仅核验引文锚点指纹模式”与内置最小合成医院目录兜底，保证 `pnpm dev` 零报错启动并跑通全部开源流程与考卷。
   - **受控离线参考层（本机 `.data/` 或受控分发）**：指南原文库、受限 DRG 参数、全量参考字典及去标识公开影像／切片像素；缺失时优雅降级并明确提示当前参考等级。
   - **部署方私有层（仓库外独立交付）**：通过支持外部依赖注入的运行时入口挂载部署方私有 HIS／LIS 适配器、编译期私有临床算子包与真实脱敏验证集，零分叉复用开源主干。
3. **清退非主线实验包袱**：通过新增 `DROP` 迁移分两批回收 13 张历史死表——`0043` 遗留的四张提案表先行，`0054..0066` 的九张旧录音表待在途专病包分支合入后回收（`payment-cutover.ts` 在 `0103` 回放阶段先于删除迁移执行，保持不改；同 PR 验证新建库、旧库升级与备份恢复三条路径下 `canonicalStateHash` 确定一致），拆除 `@open-artifact` 与 `pi-codemode`，冻结归档 `origin/feat/openui-genui-650`，并将 `agent-mirage` 与分析湖仓排除出默认运行及普通业务 CI 热路径。

## Alternatives considered

- **按模块强行导出约 35 张表的残缺 DDL 子集建库**：破坏现行连续迁移版本号校验、`canonicalStateHash`、共享 `fhir_resource` 表及 `diagnostics → outpatient_case` 跨模块外键，收益远小于风险。
- **外键门禁只允许指向 `kernel` 与 `identity` 并追溯扫描全部迁移**：现行 schema 中已有 112 条跨模块外键约束，其中 53 条指向 L0/L1 常驻层（包括常驻的 `hospital-catalog`），其余 59 条指向其他业务模块；历史迁移不可改写，追溯扫描会立即全红。因此改为允许指向全部 L0/L1 常驻表，并对其余 59 条实行棘轮。
- **按部署方复制源码另建仓库裁剪**：首次部署看似省事，但后续缺陷修复、提案流与专病能力升级无法跨部署方复用。
- **要求开源使用者先行拉取全套离线参考与指南库才允许启动**：抬高首次体验门槛并引入公开分发合规耦合。

## Acceptance criteria

- 不挂载受控指南原文库、受限 DRG 规则包与全量参考字典时，干净环境可正常启动并跑通 `2+1` 黄金案例演示与开源专病包考卷（引用校验走锚点指纹模式，医院基线走最小合成目录兜底）。
- 在 `specialist-lite` 切片下关闭内置住院、收费、药房与 DRG 模块并绑定模拟外部窄端口时：门诊免挂号接诊、检查结果闭环与院后随访无死锁跑通；查询未接外部药房端口的患者用药返回“未知／外部系统持有”而非空数组阴性；已关闭模块的 HIS 操作与 FHIR 资源被拒绝访问。
- `workspace.world_mode` 与运行配置不匹配时进程启动直接报错退出；转 `implemented` 的落地 PR 同步更新或交叉链接上述被取代的 `implemented` Agent Notes。

## Risks

- 模块构造从 `runtime.ts` 下沉至 `ModuleHost` 自装配期间，须完整保留 `createClinMeshRuntime` 返回形状以保护百余个既有集成测试。
- 纵向照护与提案模块在模块层级图中须归入业务应用层而非仿真专用层，避免 `live` 生产切片反向依赖 `case-simulation`。
