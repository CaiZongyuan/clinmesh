# 临床助手能力与协作指南

本文说明内置 `Clinician Assistant` 的委托身份、起草与页面辅助边界。工具投影由 [`agent-capabilities.ts`](../../packages/contracts/src/agent-capabilities.ts) 与 [`hisOperationCatalog`](../../packages/contracts/src/his-operations.ts) 定义，技术合同见[Agent 接入与能力边界](../architecture/agent-integration.md)。

<a id="业务会话"></a>

## 外院资料

责任医生本人可在接诊资料浮窗打开原件。使用 CLI 时，按[医生 Skill](../../apps/cli/skills/clinmesh-doctor/SKILL.md)查询本次挂号的资料列表，逐项核验指标或按确切版本忽略归档。助手不能代办这些操作，详见[外院资料权限](../architecture/agent-integration.md#外院资料权限)。

## 检查结果闭环

门诊医生、随访护士可用 `clinmesh longitudinal closure list` 查看当前岗位可读的闭环，附加 `--patient-id <patient-id>` 限定患者。用 `clinmesh longitudinal closure read --closure-id <closure-id>` 查看待回申请和逐版本待复核状态。本人负责的医生核对详情后，可用 `clinmesh longitudinal closure review --input @closure-review.json --idempotency-key <key>` 提交闭环编号、患者编号、报告编号和版本，字段见 [医生 Skill](../../apps/cli/skills/clinmesh-doctor/SKILL.md)。只读命令不代替医生确认，见[操作边界](../architecture/agent-integration.md#检查结果闭环查询)。

核对后从工作列表或顶栏打开「闭环签批」，核对报告版本和待回申请，保存说明与下一步。预演后由医生本人签批。CLI 对应 `clinmesh longitudinal action edit`、`preview` 和 `apply`。版本变化时重新读取并核对，禁止将旧说明自动套用到新版。参见[逐版放行与更正追回](../architecture/examinations-and-reports.md#闭环逐版放行与更正追回)。

## 照护计划

门诊医生、随访护士及其获授权助手可用 `clinmesh longitudinal care-plan list --patient-id <patient-id>` 查询当前岗位有权读取的计划，用 `clinmesh longitudinal care-plan read --plan-id <plan-id>` 核对签批目标和方案。

门诊医生查询候选时附加 `--subject-kind outpatient --subject-id <case-id>`。无当前就诊时可用 `--subject-kind patient --subject-id <patient-id>`。助手从已采用的候选中起草[计划建议](../architecture/agent-integration.md#照护计划查询与提议)，医生核对个体目标、日程、异常升级和责任分配后采纳或编辑。采纳后仍需责任医生本人单独预演并签批计划组。预演结果变化时重新核对摘要，助手和护士均不可代签。

## 随访工作项

门诊医生、随访护士及其获授权助手可用 `clinmesh longitudinal work-item list --patient-id <patient-id>`、`clinmesh longitudinal work-item read --work-item-id <work-item-id>` 与 `clinmesh longitudinal work-item outreach list --work-item-id <work-item-id>` 只读查看随访工作项及外发／原始问答记录。认领（`claim`）、人工联系与入口交付登记（`record-contact`）、升级责任医生（`escalate`）与结案（`resolve`）均仅限有权人类本人执行，具体示例与错误合同见 `clinmesh-followup` Skill 与[随访工作项查询与人工处置边界](../architecture/agent-integration.md#随访工作项查询与人工处置边界)。

## 业务会话与能力策略

患者入口须由有权处理该事项的人类职工签发。`clinmesh identity patient-channel entry issue` 不接受任何 Agent Grant。令牌丢失时，查回执或重试原幂等键都无法找回明文；请由职工重新签发，旧入口随即失效，原核对锁定仍然有效。见[患者通道认证](../architecture/security-and-reliability.md#患者通道认证)。

助手对话绑定登录账号、工作空间、Epoch、当前患者及创建时的执业岗位。它以 `actor-clinician-assistant` 委托会话行动，不转发或缓存医生的 Cookie／token。其他页面切岗不影响已有对话；登出、会话过期或委托岗位停用后，下一次调用被拒绝，已有草稿与提议保留。

临床右栏保留对话、`@` 资料引用、语音听写、发送与停止，顶部保留新建、历史、更多与收起。模型和推理选择在设置页，开发反思与会话上下文检查在开发者工具；分支、侧边追问、上下文占用环与逐条回复的模型和耗时不出现在临床右栏。高级组件仍在全屏聊天等入口复用，自动压缩继续在后台执行。

内置助手只能直接执行当前岗位允许的查询、只读预检与提议。直接业务命令、医生草稿写入和会写入预览记录的预检不出现在工具面，调用入口也拒绝它们。认证、密钥、纯人类治理入口、隐藏内容与私密字段继续受黑名单保护；模块、世界、岗位、访问范围与部署策略不能由提示词或审批放宽。能力响应保留原 `policyMode` wire 值，实际可用内容以工具投影为准。

<a id="医生诊疗栏目与-tool-发布"></a>

## 内置能力与工具分层

| 能力 | 行为与人工边界 |
| --- | --- |
| 读取与核查 | 读取医生可见病例、报告、体征、指南、评分与目录，执行只读预检，不返回隐藏病例真值、密钥或影像／切片像素 |
| 临床起草 | 经 `clinical-changeset.propose` 写入待签批变更的智能体草稿层，不改医生内容或正式记录；右栏只回一行起草位置，医生在中栏采纳与签批 |
| 修改采纳 | 仅医生本人可在 `clinical-changeset.edit` 中用 `adoptedFromDraftId` 指定建议。独立手写不采纳。过期建议须医生核对后逐操作确认（`confirmStale: true`），助手不能代为确认。见[接入合同](../architecture/agent-integration.md) |
| 操作建议 | 经第 ② 档操作提议机制提出具体建议（包括问诊追问），按审批设置处理；右栏不重复审批同一事项 |
| 页面辅助 | 读取页面、导航、切换页签、展开收起、滚动定位、打开入口和搜索输入；责任控件只能高亮说明 |
| 表单代填与撤销 | 未接入单轨的工作面可在浏览器内暂存并撤销助手修改，保留医生手改；已接入单轨的临床草稿统一走待签批变更，不通过表单代填保存业务 |
| 非临床审批 | 工作偏好建议可挂起等待本人确认或拒绝，重启后恢复原审批；确认不授予临床命令权限 |
| 可选只读代码执行 | 默认关闭，管理员开启后仅用于编排查询；提议、预检、页面操作与工作偏好不能在代码执行中绕过门禁 |
| 信息卡片与协作画布 | 展示指南依据、评分、病例摘要与分析产物；保持只读临床投影与既有插件、导出策略边界 |

医生可亲自录入查体发现。智能体可附出处引用已记录的客观测量原值，或逐字引用同诊次[口述查体专道定稿](../architecture/outpatient-workflows.md#门诊知情听写与医生口述)提出建议，由医生在中栏逐条核对采纳。普通听写不得生成查体发现。不得臆造查体发现、检验结果或未公开诊断。所有正式业务写入继续经共享命令执行器、版本校验、幂等与审计，临床助手没有另一套状态机。

### 第 ② 档操作提议与授权

管理员按目标操作配置 `agentWriteApproval.operations`，可从能力矩阵核对生效模式。`agent-action.propose` 在提出时固定模式，改设置不追溯已提事项。审批人须有目标岗位与患者范围权限，不能自审。

| 模式 | 处理方式 |
| --- | --- |
| 逐条 `per-item`（默认） | 逐条核对；批量中含逐条项则整批拒绝 |
| 批量 `batch` | 可一起批准，各项独立执行，逐项核对结果 |
| 免审批 `auto` | 提议落库后由服务端分发，助手不能直调目标命令；中断后查原回执，不自动重跑 |

外部智能体须有提议入口权限，将目标操作列入授权清单 `proposeOperationIds`（`'propose'`，仅可提议），不能同时列入 `operationIds`（`'invoke'`，直接调用）。这与目录操作自身的 `mode: 'propose'` 不同。内置助手通过锁定岗位的委托会话提出，不借用外部授权。三种设置都不能放开高危写入或让助手触发签批预演；仅 `sandbox` 专用评测授权可在授权范围内代行被测医生操作。

### 平台管理与院内集成目录操作速览（与 `clinmesh` CLI 共享）

内置助手只投影操作目录中符合委托规则的子集。人类 CLI、外部智能体授权与内置助手具有各自的身份合同；不能把某项操作允许人类调用理解为助手也可代理执行。平台治理、术语映射、院内接入、报告入账、科室排班与模型配额以各自操作目录和 [CLI Skills](../../apps/cli/skills) 为准，内置助手不投影直接命令工具。跨运行入口的身份、岗位与恢复细则见[Agent 接入合同](../architecture/agent-integration.md#77-agent-cli-与-operation-catalog)。

- **专病包正式安装与版本查询**：`admin.disease-packs.install` 和仅 sandbox 开发可用的 `admin.disease-packs.dev-reload` 为人类管理员专属高危写入，彻底排除出助手及全部外部 Agent Grant，经原幂等键恢复回执；均只安装，启用由管理员独立执行。生产／live 发现面隐藏开发重载，直接调用在读取开发文件前拒绝。`admin.disease-packs.versions.list` 按工作区只读查询永久保留的版本和证据。详细合同见[临床决策支持](../architecture/clinical-decision-support.md#统一时点提示卡适应症黄牌表型识别与考卷启用门禁)，命令示例归[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md)。

- **患者长期专病入组**：确认及退出只由责任医生本人执行。智能体可获授权读取入组、核验完整退出影响和定位入口，不可代点。责任、依据、修订及原键恢复规则见[患者长期入组合同](../architecture/clinical-decision-support.md#患者长期入组与主体绑定)，操作示例归[医生 CLI Skill](../../apps/cli/skills/clinmesh-doctor/SKILL.md#患者长期专病入组)。
- **本次就诊专病采用**：助手可按授权读取指定主体的锁版与状态。本次采用、停用和恢复自动均由责任医生本人操作，不改变患者长期入组。
- **诊前补充病史读取**：门诊医生与内置／获授权助手在接诊后可通过 `clinmesh doctor case previsit get --case-id <case-id>`（`outpatient.previsit.read`）按当前病例照护权限只读查看诊前小结、填写人、原话出处、红旗与待补问；接诊前返回 `WORKFLOW_CONFLICT`。诊前自报事实在采信或采纳草稿前不进入评分与红线，规则见[诊前补充病史](../architecture/outpatient-workflows.md#诊前补充病史)与[接入合同](../architecture/agent-integration.md#77-agent-cli-与-operation-catalog)，命令示例归[医生 CLI Skill](../../apps/cli/skills/clinmesh-doctor/SKILL.md)。
- **住院每日照料与监测读取**：住院医护及内置／获授权助手可通过 `inpatient.ward-monitoring.read`、`inpatient.monitoring.read` 及只读宏 `macro_inpatient_briefing` 获取病区床位风险梯度、MEWS 拆解、24h 出入量、床旁血糖与护理交班摘要（不暴露 `Case Truth`）；三项监测写入（`inpatient.fluid-io.record`、`inpatient.glucose.record`、`inpatient.daily-care.record`）均为 `high-risk-write`，须由医护本人经确认控件（`data-agent-confirm`）提交，命令示例归[住院 CLI Skill](../../apps/cli/skills/clinmesh-inpatient/SKILL.md)。

<a id="反馈时序"></a>

## 页面辅助与反馈

`workspace.events` 是职工浏览器专用的 NDJSON 失效通知流。Agent 可通过 `clinmesh operations schema workspace.events` 了解帧格式，但不能用 Agent 令牌订阅。获取最新业务状态时，使用当前授权允许的业务查询，不把通知或游标当作临床事实、写入版本或命令回执。

临床助手辅助操作时只轻高亮目标位置。提交、签署、确认、作废、发送、临床采纳、检查取消／重试等责任控件由人亲自操作；助手不能在右栏获批后代点。草稿的替换、追加、忽略、丢弃与撤销本轮同样由本人操作；建议展开、目录／药品资料／评分重读仍可辅助执行。设计系统使用页面责任标记，前端桥接在真实目标与祖先上强制检查，点击、press、键盘提交、导航回退及 WebMCP 共用该边界，临床字段的等价值修改也不能放行，确认策略与右栏审批不能改变该边界。

门诊与住院检查默认行内取消／重试；达到条件后从“更多”进入多选，选中后才出现紧凑操作条。助手可以打开入口、搜索和选择记录，行内责任按钮、批量核对及最终执行均由人操作。既有患者／就诊范围、资格、逐项版本校验、失败结果和原回执恢复不变。

信息卡片保持临床用语，不重复展示免责条或源码摘要。右栏的起草回执只定位中栏，不提供临床数据的采纳、批准或签批按钮。工作偏好等非临床审批保留可见的人工确认与拒绝；拒绝、超时或失效都不能触发临床命令。

## 异常、冲突与恢复

职工本人可运行 `clinmesh personal-item list` 查看当前岗位待办，助手不能代查。用 `clinmesh personal-item list --key <item-key>` 打开前会重新核对权限；若返回 404，刷新列表，不再使用旧键。详见[本人事项查询边界](../architecture/agent-integration.md)。

遇到[下游退回或取消](../architecture/orders-and-pharmacy.md#下游退回与新组重签)，助手可提示来源和理由，只有医生本人能选择原组并建立重签关系。已有独立草稿时由医生查看、签批或丢弃，助手不自动关联；外部已受理但来源变化时由医生核对回执，不重复发送。

- 委托会话失效后重新登录并核查已有草稿／提议，不通过换工具或页面点击绕过授权。
- 版本冲突、预检警示与未完成签批由中栏处理；操作提议按其原审批模式处理。
- 结果未知时沿用原操作与幂等键查询回执，不换键重复执行。恢复合同见[输入、输出与恢复](../architecture/agent-integration.md#79-输入输出与恢复)与[临床工作流](../architecture/clinical-workflows.md#连续办理私稿与逐项原回执恢复)。
- 页面刷新、切患者、停止或桥接超时使瞬时页面动作失效，不自动重放。未接入工作面的浏览器代填不保存业务。
- 开发反思只在开发／测试环境提供，按原脱敏与人工落盘策略执行；生产构建继续剥离相关模块。会话上下文检查按需打开，不占用临床右栏。

取舍依据见[内置助手提议与页面人工责任决策](../decisions/implemented/architecture/2026-12-10-assistant-proposals-and-human-page-responsibility.md)。
