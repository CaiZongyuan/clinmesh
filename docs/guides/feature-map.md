# Preview 功能地图（Feature Map）

本文汇总 ClinMesh 原有全院能力与 Preview 重构后的入口、装配边界和可用状态，帮助演示者、医院各岗位、患者与评测人员从同一入口判断当前环境能办理什么、结果在何处核对以及下一步交由谁接手。各岗位的逐步操作与常见阻塞恢复见[十个职工岗位与患者操作手册](role-playbooks.md)；具体业务状态机与安全合同由[系统架构](../ARCHITECTURE.md)、[医院业务全景](../BUSINESS.md)与对应详细文档拥有，二者不一致时以代码实现及对应 owner 文档为准。

## 快速导航与核心业务主线

| 你现在的目标 | 优先入口 | 边界说明 |
| --- | --- | --- |
| 从零启动、装配切片与配置模型／语音 | [部署与运行指南](deployment.md) | 独立环境操作，不覆盖正在验证的数据库 |
| 判断某项能力在当前配置是否可用 | [两轴装配与预设切片差异](#两轴装配与预设切片差异) · [全院功能地图](#全院功能地图) | 能力受世界模式、业务范围、模块开关、部署策略与岗位权限共同约束 |
| 按岗位完成一次业务操作或跨岗位交接 | [十个职工岗位与患者操作手册](role-playbooks.md) | 覆盖十个可登录职工岗位、患者端及跨岗位平台能力 |
| 走完固定冠脉介入住院与 DRG 账本闭环 | [PCI 黄金病例从零岗位演示](pci-demo.md) | 零外部模型依赖，独立验证住院、手术、结算与归档冻结 |
| 了解临床助手、提案审批与 CLI 边界 | [临床助手能力与协作指南](agent-capabilities.md) | 智能体只提案，正式临床与财务写入由责任人原位签批 |
| 核对预问诊、随访、黄金案例 v2 与三臂评测现状 | [专题能力现状与建设中边界](#专题能力现状与建设中边界) | 明确区分当前已交付能力与在途建设项，不把规划写成可执行步骤 |

门诊与住院医技申请从开单到完诊后医患闭环的共享主线如下（文字操作步骤见[岗位操作手册](role-playbooks.md#从申请到告知的四次独立确认)）：

```mermaid
flowchart TD
    O["门诊医生签批检验／检查"] --> G{"当前装配收费策略"}
    G -->|"全院内置收费 (required)"| C["收费员核对并足额收款"]
    G -->|"院方把关 (external) 或免收 (waived)"| E["按策略放行"]
    C --> Q["进入医技受理队列"]
    E --> Q
    I["住院医生签批检查"] --> N["病区护士按采血管核对并送检"]
    N --> Q
    Q -->|"标准启动常驻调度"| R["系统执行者受理、执行并回报"]
    Q -.->|"无常驻调度的定向演练脚本"| X["停留在待执行队列，保留现场排查"]
    R --> D{"报告返回时点"}
    D -->|"在诊期间"| A["原就诊检验检查页阅读并确认已阅"]
    D -->|"完诊后已交接闭环"| B["医生本人事项逐版核对"]
    B --> S["闭环签批：保存说明、预演、本人签批、签发患者入口"]
    S --> P["患者端 /p/results 身份核验并逐次确认"]
    P --> H["医生回查同版本告知记录，核对剩余责任"]
    H -->|"报告发生更正"| T["撤回受影响旧说明，医生处理待追回与新版核对"]
```

## 原有能力与 Preview 重构后的核心变化

ClinMesh 在保留原有中国公立医院全院门诊、住院、手术 PCI、医技、药房、收费医保与 CHS-DRG 业务内核的基础上，经 Preview 重构落地了以下直接影响使用习惯的结构性变化：

- **统一待签批变更单轨（`clinical-proposal`）**：门诊病历、诊断、检查、处方及住院医嘱、检查与出院统一接入服务端待签批变更。医生修改或清空字段会锁定原位，助手只在建议层起草；医生可逐项采纳、直接编辑采纳或按组丢弃建议，过期建议须经本人核对确认，底部统一预演后由本人签批，预演失效或版本冲突时自动清除确认并要求重新预演。详细合同见[待签批变更与工作面](../architecture/clinical-workflows.md#待签批变更与工作面)。
- **内置助手只提案与第 ② 档审批**：内置 `Clinician Assistant` 以委托身份 `actor-clinician-assistant` 行动，只执行当前岗位允许的读取、只读预检与起草提议，不代签临床或财务正式命令；非临床／第 ② 档操作提议按管理员在「设置 → 智能体提议审批」（`/settings/agent-write-approval`）配置的逐条 `per-item`、批量 `batch` 或免审批 `auto` 处理。详见[临床助手能力与协作指南](agent-capabilities.md)。
- **完诊后检查结果闭环（`longitudinal-care`）与轻量患者端（`/p/results`）**：启用 `longitudinal-care` 时，门诊医生可携带待回检查完诊并自动承接检查结果闭环；报告返回后经「本人事项」逐版复核、在「闭环签批」保存／预演／签批动作组，并签发一次性患者结果入口。患者在独立轻量端 `/p/results` 核验出生日期后只读取获准放行的说明与安全进度、逐次确认知晓；报告更正自动撤回受影响旧说明并生成医生「待追回」责任。详见[检验、检查与报告](../architecture/examinations-and-reports.md#闭环报告逐版复核)。
- **门诊双模式知情听写与医生口述**：语音能力可用时，门诊悬浮问诊提供「环境听写」（患者知情开关、隐私暂停 `P`、跨日拒绝锁与口述查体专道定稿引用）与「按住口述」（`Alt + Space` 本人直接编辑聚焦字段，独立于拒绝锁），支持云端百炼、院内自托管 FunASR／CosyVoice 及策略允许时的浏览器语音回退；语音或模型不可用时退回文字录入。详见[门诊知情听写与医生口述](../architecture/outpatient-workflows.md#门诊知情听写与医生口述)与[部署指南](deployment.md#4-配置-ai-provider患者档案必需)。
- **两轴装配、11 窄端口与 8 项部署策略**：服务端由薄内核与 22 个规范模块组成（3 核心 + 11 业务域 + 8 可独立删除的可选插件），按 `worldMode × capabilityScope` 两轴装配，通过 `/api/assembly/v1/capabilities` 向全体已登录职工暴露 11 个院内集成窄端口状态、8 插件启停态、8 项外发部署策略与诊间单点拉起签名模式。详见[系统范围与拓扑](../architecture/system.md#31-模块化单体)。
- **请求级执业岗位、照护团队与按岗位懒加载**：每次写入重验请求级执业岗位、照护团队责任与访问裁决；Web 职工工作台按岗位拆包懒加载，未启用模块与无权页面不向当前会话开放，并由职工首屏与患者端首屏预算门禁守卫。详见[测试策略](../TESTING.md#性能合同)。

## 两轴装配与预设切片差异

同一套代码通过 `.data/runtime-assembly.json`（Runtime Assembly Profile v2）的 `worldMode`（数据世界）与 `capabilityScope`（业务范围）两轴组合驱动五套规范预设。组合 `live × full-hospital` 会被启动守卫直接拒绝（`LIVE_FULL_HOSPITAL_NOT_ALLOWED`），因真实医院的全院流程由院内既有 HIS 承担。

| 预设标识 | 名称 | 数据世界 | 业务范围 | 默认收费门禁（`paymentGatePolicy`） | 默认启用模块与可选插件边界 | 典型用途 |
| --- | --- | --- | --- | --- | --- | --- |
| `full-hospital` | 全院全景 | `sandbox` | `full-hospital` | `required`（内置本地收费） | 全部 3 核心 + 11 业务模块；默认开 `drg-cn`、`voice`、`fhir-interop`、`imaging-viewer`，关 `collaboration-canvas`、`remote-distribution`、`lakehouse`、`agent-mirage` | 默认本地演示与全院跨岗位回归 |
| `specialist-lite` | 专科轻切面 | `sandbox` | `specialist-lite` | `external`（不走本地收费） | `identity`、`hospital-catalog`、`data-governance`、`clinical-evidence`、`cds`、`outpatient`、`clinical-proposal`、`longitudinal-care`、`agent-runtime`、`case-simulation`；全部 8 个可选插件默认关闭 | 模拟专科轻量进院形态（缺内置药房／医技时走外部可写端口或结构化指令） |
| `p-01` | P-01 诊前与诊中协作 | `live` | `specialist-lite` | `external` | 核心 3 模块 + `clinical-evidence`、`cds`、`outpatient`、`clinical-proposal`、`agent-runtime`；无 `case-simulation` 与 `longitudinal-care`，8 插件默认关闭 | 真实世界诊中协作部署演练与接口联调 |
| `p-02` | P-02 检查结果闭环 | `live` | `specialist-lite` | `external` | 核心 3 模块 + `clinical-evidence`、`cds`、`clinical-proposal`、`longitudinal-care`、`agent-runtime`；无 `outpatient` 与 `case-simulation`，8 插件默认关闭 | 真实世界外部申请／报告入站与检查结果闭环联调 |
| `p-03` | P-03 智能随访 | `live` | `specialist-lite` | `external` | 与 `p-02` 相同，支持可选叠加 `outpatient`；无 `case-simulation`，8 插件默认关闭 | 真实世界纵向随访切片部署演练（完整随访计划与运营台见建设中边界） |

> [!IMPORTANT]
> `live`（真实诊疗世界）当前仅用于单机部署演练与院内接口联调，默认关闭全部 8 项外发部署策略且严禁写入未脱敏真实患者信息（PHI）或用于真实患者临床试点；空库初始化、8 项部署策略、服务端端点登记与凭据主密钥配置详见[部署指南](deployment.md#8-真实诊疗世界live初始化部署策略诊间拉起与可观测性)。

### 关键配置维度速查

| 配置维度 | 生效规则与可观察表现 | 详细 Owner |
| --- | --- | --- |
| 收费门禁策略（`paymentGatePolicy`） | 仅在 `full-hospital` 且启用 `billing` 且策略为 `required` 时走本系统收款放行；`specialist-lite` 下配置 `waived` 保持免收，其余一律按 `external`（院方把关）生效，不依赖本地缴费状态。病例本身不会自动切换收费策略 | [检验、检查与报告](../architecture/examinations-and-reports.md#门诊独立检查的应收与执行门禁) |
| 8 个可选插件 | `drg-cn`（DRG 分组核定）、`voice`（语音转写合成）、`fhir-interop`（只读 FHIR R5）、`imaging-viewer`（影像／病理阅片）、`collaboration-canvas`（协作画布，须策略允许插件写业务库）、`remote-distribution`（离仓远端分发）、`lakehouse`（DuckLake 与 `/research` 科研空间）、`agent-mirage`（仅 `sandbox` 实验性只读 VFS）。停用模块返回 `503 MODULE_DISABLED` | [系统范围与拓扑](../architecture/system.md#31-模块化单体) |
| 模型与语音降级 | 固定 PCI 与五例心肾专病病例包零外部模型依赖即可跑通全流程；未配置外网或院内模型时自由问诊与助手不可推理，但结构化病历、诊断、医嘱、检查与闭环照常运行；语音未配置或被部署策略禁用时退回文字录入，不在策略禁止时偷偷回退浏览器语音 | [部署指南](deployment.md#4-配置-ai-provider患者档案必需) |
| 院内接入与只读探测 | 11 个窄端口按 `unconnected` / 外部适配 / `internal` 绑定，可在「设置 → 模块与数据包」核对实时同步状态与接入评估清单 | [院内接入评估清单与只读探测指南](integration-assessment.md) |

## 标准启动与定向演练样本的区别

遇到「已缴费但报告一直显示待执行」或「登录进去队列为空」时，先辨认当前服务运行方式：

| 维度 | 标准启动（`pnpm dev` / `pnpm dev:server` / 生产 `start`） | 定向演练样本或无常驻调度的测试脚本 |
| --- | --- | --- |
| 后台 Outbox 调度 | 标准入口（`apps/server/src/index.ts`）以 `autoDispatchIntervalMs: 250` 周期调度持久 Outbox，自动领取已满足收费或送检门禁的医技任务并产出合成报告 | 定向脚本若仅手动推进特定预置任务而未开启常驻周期调度，新开立的检验或检查申请即使已付清或已送检，也会停留在 `issued`（界面显示「待执行」）并排队等待后台领取 |
| 初始数据状态 | 全新 `sandbox` 库不含待诊患者，须先以管理员准备固定 PCI 或五例心肾专病包后按岗位推进；`live` 空库不含任何演示账号或合成病例 | 往往已预置至某个中间状态（例如完诊后待复核报告的闭环起点），仅供验证目标切片，不应据此推断全院均免挂号或免收费 |
| 业务时钟 | `sandbox` 为受控虚拟时钟，需验证跨日事件时由管理员显式推进；普通门诊检验回报无需推进虚拟时钟。`live` 定时推进真实墙钟 | 可能锁定在固定演练时刻；切勿在未查明原因前清库、重复扣款或随意推进时钟 |

## 角色、登录岗位与系统主体区分

ClinMesh 严格区分「可登录的人类职工岗位」「患者通道」「授权角色（规划／扩展态）」「受控系统执行者」与「智能体身份」，任何岗位权限与患者范围均由服务端重验，不在前端凭菜单放行：

| 身份类别 | 岗位或主体 | 路由／入口 | 当前状态与说明 |
| --- | --- | --- | --- |
| 可登录职工（10 个基础岗位） | 管理员、挂号员、分诊护士、门诊医生、收费员、药师、住院医生、病区护士、病案人员、医保办 | `/scenario-data`、`/registration`、`/triage`、`/consultation`、`/billing`、`/pharmacy`、`/inpatient`（`live` 管理员默认落 `/settings/staff`） | 全部已实现；`sandbox` 合成演示账号邮箱由 [`accounts.ts`](../../apps/server/src/modules/identity/domain/accounts.ts) 与[部署指南](deployment.md#5-启动并验证)公开维护（口令按部署环境配置，不在文档中明文保存）；`live` 经一次性激活码 `/activate#code=...` 自设口令 |
| 患者端（第 11 类读者） | 患者本人（或受权查看结果说明者） | `/p/results`（须使用职工签发的完整一次性链接） | 检查结果说明查看与逐次确认已实现；诊前预问诊与随访回复见下方建设中边界 |
| 已定义角色（尚无独立工作台） | 随访护士（`followup-nurse`） | 当前路由回落 `/`（无独立随访运营台页面） | 角色枚举、照护团队权限与 CLI 闭环查询已接入；独立随访运营台与长期计划队列**建设中**（见下方） |
| 受控系统执行者（不可登录） | `actor-system-background`、`actor-lis-system`、`actor-ris-system`、`actor-pathology-system` | 仅进程内白名单由持久 Outbox 与调度器驱动 | 无登录口令，无「检验科手工执行」界面；另有预留系统角色枚举 `previsit-intake-system`、`followup-care-system` 供后续切片启用 |
| 智能体身份 | 内置助手 `actor-clinician-assistant`；外部任务 Agent（`Agent Capability Grant`） | 右栏／`/chat`／`/agents`；`clinmesh` CLI | 只能读取授权范围与起草提议；外部评测专用 Grant（`purpose = 'evaluation'`）仅限 `sandbox` 签发且全链路留痕 |

## 全院功能地图

下表按业务模块汇总当前仓库的全部能力与入口。状态标记含义：**已实现**（标准 `sandbox × full-hospital` 可直接执行）、**需特定条件**（依赖可选插件、特定装配策略、模型／语音／素材配置、CLI 或多岗位权限）、**建设中**（设计或部分底层原语在途，当前不提供完整可执行操作步骤）。

### 1. 仿真环境、病例准备与数据治理

| 能力项 | 适用岗位 | 入口／操作面 | 配置前提 | 状态 | 操作手册或 Owner |
| --- | --- | --- | --- | --- | --- |
| 五例心肾专病病例包准备 | 管理员 | `/scenario-data` → 演示准备；`clinmesh admin authored-case-pack prepare` | `sandbox` + `case-simulation` | 已实现 | [A01](role-playbooks.md#role-a) · [仿真架构](../architecture/simulation.md#103-场景定义) |
| 固定 PCI 病例与目录准备 | 管理员 | `/scenario-data` → 演示准备 | `sandbox` + `case-simulation` + `inpatient` | 已实现 | [A02](role-playbooks.md#role-a) · [PCI 演示](pci-demo.md#页面准备与入院) |
| 患者库浏览、自述修订与受控病例真值核对 | 管理员 | `/scenario-data` → 患者库 | `sandbox`；真值折叠区仅管理员只读 | 需特定条件 | [A03](role-playbooks.md#role-a) · [Case Truth](../architecture/simulation.md#105-case-truthpersona-与-action-trace) |
| 虚拟时钟推进与 Epoch 重置（保留／清空患者库） | 管理员 | `/scenario-data` | 仅 `sandbox`；单次推进 ≤ 366 天 | 需特定条件 | [A06](role-playbooks.md#role-a) · [重置与隔离](../architecture/simulation.md#106-重置与-epoch-隔离) |
| 影像／病理公开去标识素材拉取、校验与病例准备 | 管理员 | `pnpm imaging:sync` / `pnpm pathology:sync` 与 `/scenario-data` | 本地 Zone 2 素材目录 + `imaging-viewer` | 需特定条件 | [影像指南](imaging.md) · [病理指南](pathology.md) |
| 统一数据目录、便携包与远端分发（`clinmesh data`） | 管理员／运维 | `/settings/modules`、`/settings/remotes`、`clinmesh data` | 远端分发需开启 `remote-distribution` 插件及策略 | 需特定条件 | [A05](role-playbooks.md#role-a) · [数据架构](../DATA.md) |
| 临床科研空间与 DuckLake 湖仓 | 获权职工 | `/research` | 启用 `lakehouse` 可选插件与数据权限 | 需特定条件 | [S05](role-playbooks.md#role-s) · [数据架构](../DATA.md) |

### 2. 门诊接诊、双模式口述与病历诊断

| 能力项 | 适用岗位 | 入口／操作面 | 配置前提 | 状态 | 操作手册或 Owner |
| --- | --- | --- | --- | --- | --- |
| 患者查找、现场挂号与院后复诊来源冻结 | 挂号员 | `/registration` | `outpatient` 启用 | 已实现 | [R01–R03](role-playbooks.md#role-r) · [门诊业务流程](../architecture/outpatient-workflows.md#现场挂号与患者来源物化) |
| 受控直入接诊（`outpatient.case.direct-intake`） | 获权系统／CLI／单点拉起 | `clinmesh` CLI / HIS API / 诊间单点拉起 | 需受控身份与策略；普通挂号页无一键直入按钮 | 需特定条件 | [R 节说明](role-playbooks.md#role-r) · [门诊业务流程](../architecture/outpatient-workflows.md) |
| 分诊主诉、生命体征录入与交接 | 分诊护士 | `/triage` | `outpatient` 启用 | 已实现 | [T01–T05](role-playbooks.md#role-t) · [门诊业务流程](../architecture/outpatient-workflows.md) |
| 候诊接诊、12 字段病历（专科动态病史）与主次诊断单轨签批 | 门诊医生 | `/consultation` → 病历记录／诊断 | `outpatient` + `clinical-proposal`；开单前置须签首版病历并确认主诊断 | 已实现 | [D01、D03](role-playbooks.md#role-d) · [临床业务流程](../architecture/clinical-workflows.md#待签批变更与工作面) |
| 自由问诊、环境听写（知情／暂停／查体专道）与按住口述 | 门诊医生 | `/consultation` → 悬浮问诊、病历字段（`Alt + Space`） | 自由问诊需模型配置；语音需 `voice` 插件及策略许可，缺省可纯文字录入 | 需特定条件 | [D02](role-playbooks.md#role-d) · [S04](role-playbooks.md#role-s) · [门诊知情听写](../architecture/outpatient-workflows.md#门诊知情听写与医生口述) |
| 专病包长期入组／本次采用、临床评分、离线指南与四关口双层质控 | 门诊医生／住院医生 | `/consultation`、`/inpatient` | `cds` + `clinical-evidence`；指南原文核验需挂载指南库 | 需特定条件 | [D04](role-playbooks.md#role-d) · [临床决策支持与质控](../architecture/clinical-decision-support.md) |
| 七项完诊门禁、带待回检查完诊交接与已完诊病例时间线 | 门诊医生 | `/consultation` → 完诊检查／已完诊病例 | 带待回检查完诊需启用 `longitudinal-care` | 已实现 | [D08](role-playbooks.md#role-d) · [完诊门禁](../architecture/outpatient-workflows.md#主接诊责任与七项完诊门禁) |

### 3. 医技检查、完诊后结果闭环与患者通道

| 能力项 | 适用岗位 | 入口／操作面 | 配置前提 | 状态 | 操作手册或 Owner |
| --- | --- | --- | --- | --- | --- |
| 门诊四类医技（检验／功能检查／放射／病理）开立、行内与多选取消／重试 | 门诊医生 | `/consultation` → 检验检查 | 需完成首版病历与主诊断；放射／病理须已安装本地素材 | 已实现 | [D05](role-playbooks.md#role-d) · [检验、检查与报告](../architecture/examinations-and-reports.md#门诊检查操作入口) |
| 在诊单份已阅与连续阅读报告 | 门诊医生／住院医生 | `/consultation`、`/inpatient` → 检验检查 | 放射／病理须在本次阅片器成功显示后开放已阅 | 已实现 | [D06](role-playbooks.md#role-d) · [I04](role-playbooks.md#role-i) · [连续阅读](../architecture/examinations-and-reports.md#门诊与住院连续阅读及集中已阅) |
| 完诊后本人事项、逐版复核、闭环动作组预演签批与患者入口签发 | 门诊医生 | `/consultation` 顶栏／队列 → 本人事项、闭环签批 | 启用 `longitudinal-care`；患者入口须由人类职工签发（禁 Agent Grant） | 已实现 | [L01–L06](role-playbooks.md#role-l) · [逐版放行](../architecture/examinations-and-reports.md#闭环逐版放行与更正追回) |
| 报告更正后撤回旧说明、待追回处理与重签入口 | 管理员／门诊医生 | 报告详情（多岗位含管理员）／管理员 CLI + 医生「闭环签批」 | 报告更正限 `administrator`；功能检查更正限人类管理员 CLI/API | 需特定条件 | [A07](role-playbooks.md#role-a) · [L07](role-playbooks.md#role-l) · [不可变报告修订](../architecture/examinations-and-reports.md#受控不可变报告修订) |
| 外送申请签发、孤儿外部报告认领、异常随访登记与 72 小时免收回诊 | 门诊医生 | `/consultation` 在诊／已完诊 → 检查结果闭环 | 启用 `longitudinal-care`（认领另需 `clinical-evidence`） | 需特定条件 | [L08](role-playbooks.md#role-l) · [认领、随访与外送](../architecture/examinations-and-reports.md#医生认领异常随访与外送追踪) · [闭环回诊](../architecture/outpatient-workflows.md#闭环回诊) |
| 患者端检查结果核验、说明阅读、安全进度与逐次确认 | 患者 | `/p/results`（一次性链接） | 已构建 `apps/patient-h5/dist` 且医生已签发有效入口 | 已实现 | [P01–P06](role-playbooks.md#role-p) · [患者通道边界](deployment.md#患者通道公网边界) |
| 诊前信息采集（预问诊：本人／家属代填、红旗提醒、医生采信） | 患者／分诊护士／门诊医生 | `/p/*` 诊前入口（规划中） | 依赖 W4-15 交付 | **建设中** | [专题说明](#预问诊诊前信息采集) · [Issue #978](https://github.com/CaiZongyuan/clinmesh/issues/978) |
| 长期照护计划（`Care Plan`）、患者随访回复／退订与随访护士运营台 | 随访护士／门诊医生／患者 | 随访运营台与 `/p/*` 随访页（规划中） | 依赖 W4-8/W4-9/W4-13 交付 | **建设中** | [专题说明](#院后随访计划与随访运营台) · [Issue #783](https://github.com/CaiZongyuan/clinmesh/issues/783) |

### 4. 处方、住院、手术 PCI、收费医保与 DRG

| 能力项 | 适用岗位 | 入口／操作面 | 配置前提 | 状态 | 操作手册或 Owner |
| --- | --- | --- | --- | --- | --- |
| 门诊本院处方、外延处方与无需用药结论 | 门诊医生 | `/consultation` → 处方 | `outpatient` + `pharmacy`（缺内置药房时走外部端口或结构化指令） | 已实现 | [D07](role-playbooks.md#role-d) · [处方、医嘱与药事](../architecture/orders-and-pharmacy.md) |
| 门诊审方／退回、部分或完整发药、住院批量发药与退药冲正 | 药师 | `/pharmacy` | `pharmacy` 启用 | 已实现 | [F01–F05](role-playbooks.md#role-f) · [处方、医嘱与药事](../architecture/orders-and-pharmacy.md) |
| 门诊检查／处方收费、合并收款、支付未知恢复与逐分配原路退款 | 收费员 | `/billing` | `full-hospital` + `billing` + `paymentGatePolicy=required` | 已实现 | [B01–B04](role-playbooks.md#role-b) · [收费、结算与医保](../architecture/billing-and-insurance.md) |
| 住院转收、直接入院、接诊分床、三方转科与出区召回清床 | 挂号员／病区护士／住院医生 | `/registration`、`/inpatient` | `inpatient` 启用 | 已实现 | [R04–R05](role-playbooks.md#role-r) · [N01、N05–N06](role-playbooks.md#role-n) · [I01、I05、I07](role-playbooks.md#role-i) |
| 住院诊断（POA）、长临／PRN 医嘱单轨签批、护士校对核停与给药 | 住院医生／病区护士 | `/inpatient` → 诊断医嘱／执行清单 | `inpatient` + `clinical-proposal` | 已实现 | [I02](role-playbooks.md#role-i) · [N02、N04](role-playbooks.md#role-n) · [住院与手术流程](../architecture/inpatient-workflows.md) |
| 住院检查开立与病区护士按采血管合管送检 | 住院医生／病区护士 | `/inpatient` → 检查检验／校对并送检 | `inpatient` + `diagnostics` | 已实现 | [I03–I04](role-playbooks.md#role-i) · [N03](role-playbooks.md#role-n) · [检验、检查与报告](../architecture/examinations-and-reports.md#门诊开立与住院护士送检门禁) |
| 手术六要素、知情同意、冠脉造影、同台转 PCI、台内基数药与耗材核实 | 住院医生／病区护士 | `/inpatient` → 手术 | `inpatient` + 固定 PCI 目录与病例 | 需特定条件 | [I06](role-playbooks.md#role-i) · [PCI 演示](pci-demo.md#造影pci-与术后用药) |
| 住院预交金、合成医保待遇、首次冻结出院结算与结算后关联更正退款 | 收费员 | `/billing` → 住院费用 | `full-hospital` + `inpatient` + `billing` | 已实现 | [B05–B06](role-playbooks.md#role-b) · [PCI 演示](pci-demo.md#出院待遇与未知组合补缴) |
| 病案首页提交、编码退回修订、正式归档冻结与归档后追溯 | 住院医生／病案人员 | `/inpatient` → 病案 | `inpatient` 启用 | 已实现 | [I07](role-playbooks.md#role-i) · [M01–M05](role-playbooks.md#role-m) · [住院与手术流程](../architecture/inpatient-workflows.md) |
| CHS-DRG 3.0 预分组、归档冻结与医保办模拟核定 | 住院医生／病案人员／医保办 | `/inpatient` → DRG 推演／医保办 DRG 复核 | 启用 `drg-cn` 插件并按部署指南配置已审核规则包 | 需特定条件 | [H01–H05](role-playbooks.md#role-h) · [DRG 规则启用](deployment.md#运行时-drg-规则启用) |

### 5. 平台协作、治理、集成与评测

| 能力项 | 适用岗位 | 入口／操作面 | 配置前提 | 状态 | 操作手册或 Owner |
| --- | --- | --- | --- | --- | --- |
| 多空间工作台切换（临床／聊天／智能体／科研／设置）与外观主题 | 全部职工 | 左侧导航轨、`/settings`、`/settings/shortcuts` | 对应模块已启用 | 已实现 | [S01](role-playbooks.md#role-s) · [前端架构](../architecture/frontend-architecture.md) |
| 内置临床助手右栏、`/chat` 全屏聊天、`/agents` 与 `/settings/model-usage` | 获权职工 | 右栏、`/chat`、`/agents`、`/settings/model-usage` | `agent-runtime` 启用；推理需配置模型或 `mock` | 需特定条件 | [S02–S03、S06](role-playbooks.md#role-s) · [临床助手指南](agent-capabilities.md) |
| 职工账号发放与 24h 激活、模块装配、部署策略与第 ② 档审批配置 | 管理员 | `/settings/staff`、`/settings/modules`、`/settings/agent-write-approval` | 人类管理员专属；值班／备班排班经 CLI `admin.duty-roster.*` | 需特定条件 | [A04–A05](role-playbooks.md#role-a) · [部署指南](deployment.md#8-项部署策略与能力矩阵) |
| 只读 FHIR R5、诊间单点拉起、入站死信与 `clinmesh` CLI | 运维／集成方／任务 Agent | `/fhir/R5/*`、`POST /api/his/v1/launch/context-exchange`、`clinmesh` CLI | FHIR 需 `fhir-interop`；外部 Agent Grant 受 `external-agent-grants` 策略控制 | 需特定条件 | [S08](role-playbooks.md#role-s) · [FHIR 与 Command 合同](../architecture/fhir-and-commands.md) · [接入评估清单](integration-assessment.md) |
| 离线十例专病回归与 `agent-harness` 单轨评测基线 | 评测人员／研发 | `GET/POST /api/sim/v1/synthetic-cases/golden-pack`、离线测试工具 | 仅 `sandbox`；专用评测 Grant 不适用于 `live` | 需特定条件 | [专题说明](#黄金案例与病例集合) · [测试策略](../TESTING.md) |
| 黄金案例 v2（`GC-CAD-001` / `GC-T2DM-002` / `GC-THY-003`）与三臂对照评测 | 评测人员 | 独立评测套件（规划中） | 依赖 W5-11c / W5-12 交付 | **建设中** | [专题说明](#三臂对照评测) · [Issue #784](https://github.com/CaiZongyuan/clinmesh/issues/784) |
| 真人扮演仿真患者与导演台 | 演示者／评测人员 | 仅 `sandbox`（规划中） | 依赖 W4-16 交付 | **建设中** | [演进路线图](../ROADMAP.md) · [Issue #783](https://github.com/CaiZongyuan/clinmesh/issues/783) |

## 专题能力现状与建设中边界

以下四类专题常在演示或评审中被直接提及，但当前分支代码处于不同交付阶段。本节严格按现行代码说明真实边界，未交付项不写成可执行操作步骤。

### 预问诊（诊前信息采集）

- **当前状态**：**建设中**（追踪 [Issue #978](https://github.com/CaiZongyuan/clinmesh/issues/978) 与 [Issue #783](https://github.com/CaiZongyuan/clinmesh/issues/783) W4-15）。
- **代码现状核对**：当前轻量患者端 `apps/patient-h5` 仅实现 `/p/results` 检查结果说明查看与逐次确认，服务端尚无面向患者的诊前问答接口、红旗预筛流程、本人／家属代填界面或医生接诊采信诊前小结页面；`packages/contracts` 已预留 `previsit-intake-system` 系统角色枚举及待核实自报事实基础设施。
- **当前可用替代边界**：若需采集患者主诉与体征，请按现行门诊路径由分诊护士在 `/triage` 录入，或由门诊医生在 `/consultation` 通过自由问诊、环境听写／按住口述与手工病历录入完成。完整诊前采集（含模型不可用时的固定题回退路径）待 W4-15 合入后补充操作步骤。

### 院后随访计划与随访运营台

- **当前状态**：检查结果闭环内的随访标记与异常随访登记**已实现**；独立的长期照护计划与随访运营台**建设中**（追踪 [Issue #783](https://github.com/CaiZongyuan/clinmesh/issues/783) W4-8、W4-9、W4-13）。
- **已可用范围**：门诊医生可在「检查结果闭环」对单份报告登记 `abnormal-followup`（按常规／高／急设置优先级与截止），并在「闭环签批」勾选「需要随访」、记录处置／承接及提请结束；管理员可通过 CLI `admin.duty-roster.*` 维护值班与备班排班。
- **未交付范围**：独立的 `Care Plan` 长期随访计划版本管理、跨日定时随访任务派发、患者端 `/p/*` 随访问卷回复与渠道退订、超时自动升级以及随访护士（`followup-nurse`）独立运营台界面尚未合入当前分支（`followup-nurse` 路由暂回落 `/`）。

### 黄金案例与病例集合

日常演示、专病回归与纵向对照评测分别对应不同的病例资产，不可按病名混用：

| 病例集合 | 涵盖内容 | 当前状态 | 进入与消费方式 |
| --- | --- | --- | --- |
| 固定 PCI 黄金病例 | 单例冠心病择期介入全住院与 DRG 账本病例 | **已实现** | 管理员 `/scenario-data` → 「准备 PCI 目录」「准备固定 PCI 病例」，步骤见[PCI 演示](pci-demo.md) |
| 五例心肾专病 `Authored Case Pack` | 病例①高危 NSTEMI（推荐门诊转住院）、②择期 LAD PCI（住院）、③临界病变 FFR 阴性药物优化（住院）、④冠心病合并 CKD 3b 围术期 PCI（住院）、⑤2 型糖尿病合并高血压与 CKD 4 期慢病调控（推荐门诊） | **已实现** | 管理员 `/scenario-data` → 「准备专病病例包（5 例）」或 `clinmesh admin authored-case-pack prepare`；零外部模型依赖 |
| 专病平台冻结十例回归集 | 在上述五例基础上增加⑥低危胸壁压痛、⑦早发冠心病伴家族性高胆固醇血症线索、⑧高龄 2 型糖尿病上腹痛非典型胸痛、⑨外院未核实肌酐升高伴胸痛、⑩妊娠期胸痛 | **已实现** | 经 `/api/sim/v1/synthetic-cases/golden-pack` 与离线回归工具消费；管理员页面 5 例演示按钮不展示后五例 |
| 黄金案例 v2（`GC-CAD-001`、`GC-T2DM-002`、`GC-THY-003` 及 `V01–V14` 变体） | 面向跨日连续责任与 14 类边界异常的纵向对照病例矩阵 | **建设中** | 追踪 [Issue #784](https://github.com/CaiZongyuan/clinmesh/issues/784)（W5-11c）；当前分支代码尚未入库，不能把现有病例⑤直接等同于 `GC-T2DM-002` |

> [!NOTE]
> 对全部 `clinmesh-authored` 病例，一旦开立其 `Case Truth` 未预置的检验或功能检查项目，系统会明确返回 `INVESTIGATION_UNSUPPORTED`（展示为“本病例未预置该检查”），绝不回退为正常参考基线或调用模型虚构结果。

### 三臂对照评测

- **当前状态**：**建设中**（追踪 [Issue #784](https://github.com/CaiZongyuan/clinmesh/issues/784) W5-12 与[演进路线图](../ROADMAP.md)）。
- **设计定位区分**：W5-12 规划在可比场景与统一评分口径下对比三类对照臂——**A 传统 HIS**（纯表单与报告操作）、**B 通用大模型**（基于同一患者人设问答输出结构化结论）、**C 智能体原生**（结合规则引擎、临床证据与待签批变更原位协作）。
- **当前代码现状**：仓库已具备 `sandbox` 专属评测授权（`AgentCapabilityGrantPurpose = 'evaluation'`，严禁用于 `live`）及离线单轨 `agent-harness` 轨迹基线（经脱敏投影至文档门户的 Agent 轨迹视图）；但三臂对照 Runner、统一自动评分与成本汇总界面尚未交付，当前分支不提供一键运行三臂对照评测的入口。运行任何真实模型评测或压测前仍须按[工程规则](../../AGENTS.md)获取当次运行的明确授权。

## 关联专题手册与合同 Owner

本文只做功能索引与边界路由，不复制下列 owner 文档的细粒度规范：

- 环境安装、参考库／指南／DRG 启用、模型与语音配置及 `live` 初始化：[部署与运行指南](deployment.md)
- 十个职工岗位、患者端与跨岗位操作步骤：[十个职工岗位与患者操作手册](role-playbooks.md)
- 固定冠脉介入住院与逐项账本演示：[PCI 黄金病例从零岗位演示](pci-demo.md)
- 胸片／胸部 CT 阅片与乳腺切片病理会诊：[影像检查使用指南](imaging.md)、[病理切片会诊使用指南](pathology.md)
- 内置临床助手委托边界、提议审批与 CLI 恢复：[临床助手能力与协作指南](agent-capabilities.md)
- 专病包离线制作、签名与考卷校验：[专病包制作手册](disease-pack-authoring.md)
- 医院进院前 11 窄端口评估与白名单只读探测：[院内接入评估清单与只读探测指南](integration-assessment.md)
- 业务状态机、数据合规与测试门禁：[医院业务全景](../BUSINESS.md)、[系统架构](../ARCHITECTURE.md)、[数据架构与素材边界](../DATA.md)、[测试策略](../TESTING.md)、[演进路线图](../ROADMAP.md)
