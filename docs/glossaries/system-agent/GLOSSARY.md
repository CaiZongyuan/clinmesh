# 系统与智能体协作域（System & Agent Collaboration）

本上下文定义 ClinMesh 的认证参与主体、受控命令与回执语义、标准互操作与审计链、临床智能体协作机制，以及机器可校验业务本体与文档门户投影模型。医院临床业务概念见[医院业务域词汇表](../clinical-his/GLOSSARY.md)，数据资产与治理概念见[数据资产与治理域词汇表](../data-governance/GLOSSARY.md)，仿真与评测概念见[仿真与评测域词汇表](../simulation/GLOSSARY.md)。

## 认证与参与

**User Account**:
可登录 ClinMesh 的人类认证身份。一个 **User Account** 可以加入多个工作空间，但不等于医院工作人员、岗位或权限。
_Avoid_: User, Practitioner, role

**Actor**:
在工作空间中发起受审计行为的认证主体，可以是 **User Account**、系统客户端或 **Agent Client**。**Actor** 与其代表的医院工作人员分别记录。
_Avoid_: User, Practitioner, role

**Agent Client**:
代表一个非人类参与者的稳定 **Actor** 身份。**Agent Client** 本身不拥有医院岗位或任务权限，必须通过单独的 **Agent Capability Grant** 行动。
_Avoid_: User Account, Practitioner, Agent Capability Grant

**Agent Capability Grant**:
把一个 **Agent Client** 在单次任务中约束到特定工作空间、数据世代、场景运行、单一医院岗位和允许行动集合的短期授权。它不等同于岗位、浏览器会话或人类确认。
_Avoid_: Agent Client, Practitioner Role, User Session, confirmation

**Workspace Membership**:
**Actor** 参与特定工作空间的资格及其可承担岗位范围。**Workspace Membership** 不表示 **Actor** 当前正以哪个岗位行动。
_Avoid_: Tenant user, account role

**Acting Practitioner Context**:
超级管理员在不改变登录身份的前提下选择的当前岗位和工作人员行动上下文。审计同时保留超级管理员 **Actor** 与被选择的工作人员。
_Avoid_: Login identity, account switch, unrestricted impersonation

## 行动与结果

**Command**:
参与者表达的单一业务意图，其执行受角色、状态和领域不变量约束。
_Avoid_: CRUD, endpoint, method call

**Effect**:
**Command** 成功后产生的可观察事实变化。
_Avoid_: Response, side effect

**Approval Grant**:
授权特定参与者在特定上下文中提交一个已预览高风险 **Command** 的一次性许可。
_Avoid_: Confirmation, yes/no flag

**Ambiguous Outcome**:
外部动作可能已经发生，但系统尚不能可靠确认成功或失败的状态。
_Avoid_: Timeout, retryable failure

**Action Trace**:
一次场景运行中按顺序保存的观察动作、**Command** 尝试、结果和 **Effect** 引用。它用于回放和过程分析，不等同于 **Audit Event**、**Provenance** 或应用日志。
_Avoid_: Audit Event, Provenance, application log, chain-of-thought

**Collaboration Trajectory**:
按内容寻址冻结且跨 **Epoch** 不可变的轻量人机协作轨迹投影（`clinmesh.trajectory.v1`），按需归并 **Action Trace**、智能体会话与用量指标、问诊记录、审批决策及 **Staged Draft** 人工字段改写 Diff，显式记录 `initiatorRef` / `executorRef` / `approverRef` 并永久剥离模型私有思维链与未揭示 **Case Truth**。
_Avoid_: Raw clickstream, model chain-of-thought log, Audit Event

## 互操作与审计

**FHIR Projection**:
从非 FHIR 权威事实生成、用于标准交换的只读资源表达。
_Avoid_: Second source of truth, bidirectional sync

**Provenance**:
说明某个临床或业务事实由谁、代表谁、通过什么活动产生或修订的来源记录。它表达临床责任出处，不等同于数据集加工演进的 **Data Lineage**。
_Avoid_: Access log, Audit Event, Data Lineage

**Audit Event**:
说明谁在什么上下文中访问或操作了什么以及结果如何的安全事件。
_Avoid_: Provenance, application log

## 智能体协作与操作面

**Clinician Assistant**:
与当前登录人类共享同一岗位授权与可见事实边界的内置临床智能体，既可在医院工作台右侧抽屉执行快速诊疗协同与草稿起草，也可在全屏聊天与个人智能体空间开展分析与生成式展示。它按运行入口与会话能力配置启用或关闭 **Generative Widget** 与 **Assistant Artifact** 能力，始终受限于 **Clinical Read View** 且不拥有越过人类提交正式临床决策的权限。
_Avoid_: Copilot, AI sidebar, Agent Client, independent personal bot

**Clinical Read View**:
依据当前岗位权限与揭示规则，从医院权威事实投影出的只读临床信息视图（涵盖病史、报告、目录、指南与确定性评分）。它不是可写数据源，且永不包含未公开病例真值或未揭示隐藏事实。
_Avoid_: Database dump, raw API, Case Truth

**Workspace Surface**:
人类临床工作者当前在工作台上看到并交互的实时视图，包含尚未提交后端的本地表单草稿、当前打开的页签与审阅控件。它是建立人机互信的共同工作界面。
_Avoid_: DOM, backend state, Command

**Staged Draft**:
由 **Clinician Assistant** 写入 **Workspace Surface**、处于待人类审阅状态的未提交修改集合。它尚未触发任何后端 **Command**，可被人类编辑、采纳或整批撤回，且不得静默覆盖人类已手工修改的内容。
_Avoid_: Committed record, Command, Proposal receipt

**UI Confirmation**:
人类在 **Workspace Surface** 的目标临床控件原位对 **Clinician Assistant** 发起的高风险界面动作作出的显式批准。拒绝可在侧栏或原位触发，但批准必须在原位核对业务内容后点击；它保护界面到正式业务提交的人机交接边界，不等同于后端签发给受限客户端的一次性 **Approval Grant**。
_Avoid_: Approval Grant, auto-submit, silent click, chat-box blind approve

**Clinical Risk Tier**:
跨越 **Workspace Surface** 与后端 **Command** 的唯一业务风险分级标准，区分只读观察（`read`）、常规可逆或草稿写入（`write`）与产生正式临床责任、不可逆状态跃迁或资金变动的高风险提交（`high-risk-write`）。前后端所有人工确认门禁均以同一风险分级为单一依据。
_Avoid_: UI-only confirm flag, per-endpoint ad-hoc check

**Volatile Interaction**:
严格绑定于当前浏览器工作台瞬时状态、在页面刷新、切换患者、断开连接或超时后必须失效且不得自动重放的界面交互动作。它与可幂等重放的只读查询或可凭回执恢复的后端 **Command** 严格区分。
_Avoid_: Durable Command, idempotent retry, background job

**Clinical Playbook**:
面向特定临床场景与岗位的精简操作指引，界定核对顺序、临床约束与异常处理路径。它按当前任务按需加载以替代冗长的全量手册，本身不构成授权、规则引擎、客观临床证据或数据摄取加工的 **Data Ingestion Recipe**。
_Avoid_: Monolithic manual, system prompt dump, Guideline Topic, Data Ingestion Recipe

**Clinical Workflow Macro**:
将特定岗位高频、固定的多步临床只读核查（如接诊全景核查、开药前安全预筛、完诊门禁核查）收敛为单一确定性复合动作的能力。它只聚合可见事实与风险提示，不产生正式业务写入。
_Avoid_: Ad-hoc script, automatic order execution, Command

**Ambient Trigger**:
在用户显式开启伴随模式后，由高价值临床事件（如新问诊终态轮次或新报告签发）自动触发的后台草稿更新回合。它严格限于只读分析与 **Staged Draft** 更新，不得抢占人类主动对话，也不得主动发起 **UI Confirmation**。
_Avoid_: Background auto-commit, silent write, keystroke watcher

**Operation Surface**:
从同一权威医院业务能力集合与 **Clinical Risk Tier** 投影出的受控访问接口形态，面向不同运行环境的参与者（如院内嵌入式交互、远程协议或命令行）暴露一致的业务语义、权限与审计边界。它不是第二套业务逻辑。
_Avoid_: Separate backend, raw API proxy, duplicated service

**Skill Receipt**:
记录某次智能体运行实际交付的 **Clinical Playbook** 集合及其版本指纹与可用状态的可审计回执。它证明指导材料已送达该次运行，但不等同于智能体已遵循其中全部规则。
_Avoid_: Execution log, Audit Event, prompt dump

**Generative Widget**:
嵌入 **Clinician Assistant** 单条回复中的瞬时交互式可视化视图，支持隔离 HTML/SVG 沙箱与按会话启用的声明式原生组件（OpenUI Lang）两种形态，均基于 **Clinical Read View** 呈现结构化分析与本地零网络交互探索，不拥有独立版本链。它既不是正式临床记录，也不是 **Staged Draft**，不得直接写回 **Workspace Surface** 或触发后端 **Command**；HTML 沙箱形态可由用户显式保存为 **Assistant Artifact**，声明式原生形态则保持轻量对话内瞬时只读视图并支持结构化文本摘要复制。
_Avoid_: Inline app, Staged Draft, Clinical record, mini-HIS

**Assistant Artifact**:
归属当前受权工作空间、数据世代、岗位与绑定病例作用域的持久化展示与分析产物，包含不可变的 **Artifact Version** 历史与数据出处说明。它用于独立审阅、多轮迭代、版本回退与离线导出，严格保持只读分析投影边界，不作为正式临床医疗记录、业务真源或离仓分发的 **Dataset Package**。
_Avoid_: Clinical Document, EHR record, Staged Draft, Workspace Surface, Dataset Package

**Artifact Version**:
某一 **Assistant Artifact** 在特定时刻的不可变内容快照与修订记录，记录来源上下文、父版本与数据出处；修订或恢复历史状态均产生新的 **Artifact Version**，不原地覆盖既有历史。
_Avoid_: Mutable draft, overwrite, file revision

**Clinical Application**:
归属特定 `Workspace`、跨 `Epoch` 持久留存且版本受控的多页面交互应用（含受信原生 React 组合与隔离编译代码沙箱两种运行形态）；运行态严格绑定当前活跃 `Epoch`、`Actor` 与 `Practitioner Role`，单向只读消费专病规则而不改写 `Disease Pack`。
_Avoid_: Plugin, Disease Pack, Generative Widget, Mini-HIS

**App Manifest**:
经 schema 校验的 **Clinical Application** 唯一声明式定义，描述导航、页面、原生与沙箱区块、数据绑定、所需权限声明与白名单 **Operation Surface** 动作；实际运行权限由服务端按当前 **Actor** 裁决。
_Avoid_: Source code bundle, RBAC policy, Disease Pack manifest

**Compute Job**:
由统一计算运行时持久管理、带租约恢复、可取消且将执行退出码与产物校验发布解耦的按需计算作业（`clinmesh.job.v1`）；当前支持受控 SQL、本地锁定 `uv`/Python 与容器隔离 Provider，计算子进程零直连主业务 SQLite，产出须经校验后方可发布为受治理 **Data Asset**。
_Avoid_: Ad-hoc shell script, interactive notebook server, synchronous HIS Command

**Schedule**:
跨进程重启持久存续的定时触发定义，支持单次、固定间隔与标准 Cron 周期、幂等执行键与触发前权限复核；既可驱动确定性系统同步与简报生成，也可发起高风险写回自动挂起待审的受控智能体回合。
_Avoid_: In-memory timer, setTimeout job, cron shell entry

**Coordinated Task**:
具有前置依赖关系、带世代号租约认领与人工确认阻塞态的持久化协作工作单元，用于串联多步骤自动化流与必须由人类医生批准的高影响写入操作。
_Avoid_: Fire-and-forget job, background thread, HIS Command

**Actor Inbox**:
按工作空间与个人 **Actor** 严格隔离的统一提醒与简报信箱，承接前沿早报、文献撤稿警示、待确认事项与定时提醒，并支持已读、稍后提醒自动重现及外部 Webhook 联动投递。
_Avoid_: Global log feed, email queue, broadcast banner

## 本体与文档投影建模

**Ontology Suite**:
由 11 类正交业务模型组成的机器可校验业务语义套件，与具体代码实现和传输协议解耦，用于显式表达医院业务实体、状态机、动作、自动联动与授权策略。
_Avoid_: Code schema, API spec, database ERD

**Implementation Binding**:
将 **Ontology Suite** 的业务语义标识独立映射到真实 Operation Catalog、FHIR 资源、前端组件与源码锚点的绑定声明；重构代码实现只需更新绑定而不改动业务语义。
_Avoid_: Hardcoded code path, inline ontology coupling

**Public Manifest**:
声明允许投影到公开静态交互式文档门户的文档页面、本体模型与资产的白名单，用于将公开文档面与内部工程资料、只读研究目录隔离。
_Avoid_: Whole-repo export, ad-hoc sidebar config

**Projection View**:
文档门户按内容类型（核心文档、术语、本体模型、Operation、决策记录等）为 **Public Manifest** 允许范围内的事实源确定性派生的默认可视化与交互呈现形态；同类内容自动获得一致视图，它是投影而非第二份事实源。
_Avoid_: Hand-crafted page, per-page TSX, view-owned facts
