# 安全与可靠性

本文拥有认证、授权、字段边界、审计、请求约束、一致性和失败语义。系统总入口见[系统架构](../ARCHITECTURE.md)，业务验证要求见[测试策略](../TESTING.md)。

## 认证、授权与审计

检查结果闭环与其 FHIR `Task` 共用编号。列表、详情、FHIR 搜索、实例、历史与指定版本读取均限制在当前工作区与 Epoch，并按当前岗位对 `diagnostic-closure` 主体的权限过滤。原就诊或患者可读不能替代闭环授权。失权后搜索不返回该项，实例与历史返回 404 `OperationOutcome`。其他 Task 仍以原就诊或患者规则裁决。

<a id="111-认证"></a>

### 认证

系统使用 Better Auth 管理 User Account、登录凭证、浏览器 cookie session 和会话撤销，永久禁用公开注册。`sandbox` 世界运行时凭 `CLINMESH_DEMO_PASSWORD` 为十个医院岗位幂等创建预置合成演示账户；`live` 世界严禁配置 `CLINMESH_DEMO_PASSWORD`（启动前即以 `LIVE_DEMO_PASSWORD_FORBIDDEN` 零写入拒绝），不安装演示场景也不创建合成账户，必须先经 `pnpm --filter @clinmesh/server live:init`（口令仅由隐显 TTY 或 stdin 输入、至少 12 位）在空库原子初始化唯一 `live` 工作区与首位激活管理员，后续职工由人类管理员经 `identity.staff-account.create` 创建岗位绑定（必选科室、住院岗位必选病区）并下发 24 小时一次性激活码（仅在 Better Auth `verification` 表存 SHA-256 哈希，页面经 `/activate#code=...` Fragment 交付并立即擦除地址栏，明文绝不落库、不进命令回执、不进日志或模型上下文），由职工本人自设至少 12 位口令完成激活（详见[真实世界空库初始化与职工一次性哈希激活决策](../decisions/implemented/architecture/2026-12-08-live-world-empty-init-and-staff-activation.md)）。Better Auth 不拥有 Workspace Membership、Practitioner Role、地点或 Scenario 权限。

每个受保护请求先验证浏览器会话，再由 ClinMesh Identity & Access 模块重新解析 active Workspace Membership、选择的 Practitioner Role、active Epoch、组织和地点，形成受信 Actor context。浏览器写请求（POST/PUT/PATCH/DELETE）统一经 `assertTrustedMutation` 校验可信同源或 `CLINMESH_TRUSTED_ORIGINS` 白名单 Origin，防止跨站伪造；发起页面通过 `X-ClinMesh-Practitioner-Role` 指定本次执业岗位，业务写请求缺失时返回 `400 PRACTITIONER_ROLE_REQUIRED`，读请求缺失时使用会话默认岗位；免岗位端点由封闭清单限定。诊间拉起选定岗位作为会话默认值。管理员更正单独携带管理员岗位，不切换整个会话；审计记录实际执行岗位。cookie 或请求体中的角色、Workspace 和 Epoch 不能替代数据库事实。

可选岗位和显式岗位切换要求当前 Workspace/Epoch 存在未删除的 FHIR PractitionerRole，并同时满足原 Membership 授权与有效岗位绑定。旧 Epoch 的岗位资源、Workspace 级绑定和原回执继续保留；reset 或重新安装场景不使尚未安装于新 Epoch 的旧岗位重新成为可选职责。显式选择缺少当前有效资源的岗位返回 `ROLE_NOT_ALLOWED`，不保存该选择；新 Agent Grant 只能绑定管理员当前可选的岗位。Location 名称仅是可选显示元数据，按当前 Workspace/Epoch LEFT JOIN 读取，位置不存在或已删除不会移除仍有效的岗位或改变 Actor 权限。

当前不发布 OAuth/OIDC Provider、JWKS、SMART configuration 或 backend services。Web 工作台内置的临床助手（`/api/agents/*`）与语音接口（`/api/voice/*`）复用当前人类 Better Auth 会话与 `assertTrustedMutation` Origin 校验；任务 Agent 使用 ClinMesh 私有的短期 Capability Grant token，不将其声明为 OAuth、SMART 或可跨系统互操作的凭据。浏览器会话与 Grant 使用不同协议表面，但都解析为同一种 Actor context。

#### 患者通道认证

挂号回执签发 `previsit`，只在首次成功时交付 `/p/previsit` 片段链接。兑换后的 `GET /api/patient-channel/documents` 和同路径 `POST` 都要求独立 Cookie 和 `X-Patient-Page` 对应同一有效诊前会话。写请求必须有可信 Origin，带 Origin 的读取也校验来源。工作区、Epoch、患者和挂号均来自 identity。初诊和未核对复诊只得到上传限制和空列表。复诊核对后可以查看本人资料的提交时间、版本、补件关系和状态。患者端没有原件读取接口。

诊前兑换、读写和长轮询按[患者通道错误合同](../../packages/contracts/src/patient-channel.ts)返回 `error.code`。重签取代原入口返回 401 `PATIENT_CHANNEL_ENTRY_REPLACED`，到期返回 401 `PATIENT_CHANNEL_ENTRY_EXPIRED`，有效期内挂号、门诊病例或 Encounter 已完成或取消返回 401 `PATIENT_CHANNEL_VISIT_ENDED`。已撤销的入口不再查询就诊状态。未知凭证或已兑换票据重放仍返回 401 `PATIENT_CHANNEL_ENTRY_INVALID`，页面与会话不符返回 403 `PATIENT_CHANNEL_SCOPE_DENIED`。正式入口失效后绝不回退进入独立试诊；未携带正式入口凭证直接访问 `/p/previsit` 时进入内存隔离的临时槽位池（默认容量 15 槽位，超出后按最久未用回收并同时使旧凭据与监控不可读）。非责任医生、跨工作区和旧世代均无法读取预问诊对话、附件识别摘要与调用快照，监控写入异常不影响患者提交，预问诊监控与四类服务模型配置路由已排除出 CLI 与 Agent Grant 操作目录。拒绝响应不含患者或就诊信息。患者端只按明确错误码切换终态，网络与服务故障保留重试。

上传使用原始 JPEG 或 PDF 请求体和 UUID `Idempotency-Key`。补交完整报告另传 `X-Supplements` 和 `X-Document-Version`。身份由服务端复查，越域返回 403 `PATIENT_CHANNEL_SCOPE_DENIED`，版本或同键内容冲突返回 409，超限返回 413 或 429，类型不符返回 415。仅本次同步命令可使用 `system:patient-channel` 的 `clinical.document.upload` 权限。对象与事务边界见[患者原件](storage.md#患者原件)。

诊前答题由身份模块锁定通道、页面、患者、挂号、工作区和 Epoch，复核后为同步调用签发专用进程内授权。`system:patient-channel` 提交 `outpatient.previsit.answer`，`actor-previsit-intake-system` 通过 `outpatient.previsit.record` 登记轮次和派生内容。两份审计与事实写入一同提交或回滚。命令键按会话、版本、操作区分，重复提交不能覆盖原答。患者页从不接受客户端指定的核对状态。

检查结果签发绑定 `result` 和 `closure/<闭环 ID>`。首次成功返回的 `entryPath` 形如 `/p/results#<一次性令牌>`。浏览器启动即移除片段，仅在内存保留令牌用于核对出生日期。兑换成功后，页面历史状态只保存 `X-Patient-Page` 的会话标识和随机恢复标记。标签页的 sessionStorage 只存该随机标记，打开新链接即清除，核验失败或后退时旧页无法恢复。标签页存储不可用时刷新需重新取得入口。读取 `GET /api/patient-channel/results` 和确认 `POST /api/patient-channel/results/confirm` 均要求该标识和独立 Cookie 所认证的已核对会话一致，避免同浏览器其他标签换领后串读或代写。职工端一次性链接限本次弹窗使用，仅交给患者本人。再次签发会吊销同事项旧入口与旧会话。确认使用既有会话写入配额，仅允许受限主体 `system:patient-channel` 在本次同步事务内对 `diagnostic-closure` 执行 `longitudinal.result.confirm`。

前后端通过 `@clinmesh/contracts/patient-channel` 的严格卡片合同校验当前进度及有效放行，前台每次完成读取后隔两秒刷新，单次等待四秒超时即清空。隐藏或离开页面先撤下内容，恢复时重新校验才显示。服务端依[闭环逐版放行与更正追回](examinations-and-reports.md#闭环逐版放行与更正追回)裁决可见说明，首次已读用于更正追回，不能推断交付、已告知或回复计时。

仅人类职工能签发一次性入口。身份模块通过所属领域解析工作区和当前 Epoch 内的对象及签发权限；诊前绑定待分诊或候诊挂号，其他作用域缺少解析器即拒绝，真人扮演仅限 sandbox。每次使用重查对象与患者。诊前按北京时间到就诊日次日零点失效，其他入口按业务时间七天失效。入口及独立 Cookie 仅存 SHA-256，恢复库时统一吊销。患者 Cookie 限 `/api/patient-channel`、HttpOnly、SameSite=Strict，live 强制 Secure；不授予职工或回调身份。患者写入必须来自受信 Origin。

结果和随访必须通过出生日期核对，复诊可选，初诊和未核对会话不能解锁既往。同一工作区、Epoch、患者和事项沿用最近一次签发记录的核对状态：锁定前核对成功清零连续失败计数，连续五次失败后锁定该事项，不自动解锁。凭据过期、吊销、换领或恢复已锁定的备份均不解除锁定。兑换和核对按自然分钟限制每来源 60 次、每凭据 6 次；单会话写入每分钟 30 次、累计 300 次，上传每分钟 4 次、累计 20 次。分钟计数在服务进程内，失败、锁定和累计额度持久化。签发、展示、核对、换领与兑换均不登记通知交付或启动回复计时。

患者通过独立 Cookie 访问 `GET /api/patient-channel/consent`，仅返回本人的通道状态。`POST /api/patient-channel/consent/opt-out` 要求受信 Origin 和空 JSON 对象。身份模块在同一事务内复核会话、领域对象与患者，以 `system:patient-channel` 全渠道退订。权限仅在同步命令内有效，模型和职工均无代写入口。退订不改变任何计划的签批。死亡关闭吊销会话并阻止再次签发。

诊前直入沿用 `actor-previsit-intake-system`。身份模块复核诊前 Cookie、会话编号、挂号和患者，仅在同步调用期间授权。直入命令要求目标患者匹配且幂等键为该会话编号，仍拒绝重复建立活跃病例。随访作用域 `followup` 绑定单个随访工作项，由 `longitudinal-care` 注册解析器并允许有权 `followup-nurse` 或责任 `outpatient-doctor` 签发或换领 7 天一次性入口 `/p/followup#<一次性令牌>`，兑换时下发 `X-Patient-Page`；患者对 `/api/patient-channel/followup*` 的全部读写经 `PatientChannelPort.withFollowup` 锁定单人单工作项与 `system:patient-channel` 进程内白名单执行并完整审计。后台同步主体不代理退订。

#### 诊间单点拉起上下文兑换（`/api/his/v1/launch/context-exchange`）

`identity` 模块提供 `POST /api/his/v1/launch/context-exchange`（已显式排除出 CLI 与 Agent Grant 目录），用于承接院内系统以单次短效签名票据发起的诊间拉起，并将载荷字段对齐 SMART App Launch 2.2.0 上下文语义（患者、就诊、执业人员、发起意图）：

- **非对称默认验签与显式降级**：使用 `jose` 默认仅接受 `RS256` / `ES256` 并支持按 `kid` 轮换（公钥或 JWKS 地址仅来自环境变量或部署方密钥文件）；强制独立校验 `exp - iat <= 60s`（不被时钟容差放宽）、时钟容差 `<= 5s` 以及 `iss`/`aud`。`HMAC-SHA256` 仅在部署显式启用降级配置时接受，并在启动日志与能力矩阵 `launchSignature` 如实标注 `'hmac-degraded'`（正常为 `'asymmetric'`，未启用为 `'disabled'`）。
- **原子防重放**：票据 `jti`（以及多岗选择时签发的短期一次性 `selectionToken`）在非权威表 `launch_ticket_jti` 原子消费，重放确定返回 `401 LAUNCH_TICKET_REPLAYED`，过期记录随后台任务清理且不进入 `canonicalStateHash`。
- **同站／跨站内嵌安全头与 Cookie**：接口恒设 `Cache-Control: no-store`、`Pragma: no-cache` 与 `Content-Security-Policy: frame-ancestors ...`（异常路径回退 `frame-ancestors 'none'`）。新页签拉起签发 `SameSite=Lax; HttpOnly` Cookie；跨站内嵌要求经 HTTPS 网关并命中部署方 `frame-ancestors` 白名单，签发 `SameSite=None; Secure; Partitioned; HttpOnly` Cookie（服务端静态入口 `index.html` 同步下发对应 `frame-ancestors` CSP）。
- **一人多岗选岗与按岗位分流**：经 `staff-identity` 端口映射执业人员后，按发起意图、就诊科室与病区匹配非管理员岗位；唯一匹配直接选定，多匹配返回一次选岗，零匹配拒绝，永不自动或显式进入 `administrator` 岗位。兑换签发的会话以选定岗位为当前岗位且 `303` 重定向目标地址带上 `practitionerRoleId`；仅 `outpatient-doctor` 按需经 `patient-encounter-feed` 与 `outpatient.case.direct-intake` 进入门诊接诊页，住院医生与其余岗位仅进入本岗位工作台，严禁触发门诊直入接诊，详见[诊间拉起非对称验签与按岗位分流决策](../decisions/implemented/architecture/2026-12-08-clinician-sso-launch-and-asymmetric-ticket-verification.md)。

### 授权模型

当前权限是以下条件的交集：

```text
(
  valid browser session + active membership + selected Practitioner Role
  OR valid Agent Capability Grant + bound single Practitioner Role + operation allowlist
)
AND active Workspace/Epoch
AND Scenario Run lifecycle permits the operation
AND route/command role allowlist
AND workflow state and target references
```

新增业务写入默认要求 active Scenario Run；当前 Workspace/Epoch 内的人类收费会话可在 completed Run 执行结算后窄财务更正或查询恢复已有退款，但门诊新冲减、新退款仍要求 active Run，closed Run 拒绝新写，见[收费、结算与医保](billing-and-insurance.md)。当前 Epoch 的人类会话可在 Run 完成后读取住院归档及其工作台依赖查询，保留原岗位、科室、病区授权和各岗位字段隔离，见[住院与手术流程](inpatient-workflows.md)。Agent Capability Grant 仍要求 active Run，不因这些人类会话例外放宽。既有 Command receipt 依照[幂等合同](fhir-and-commands.md#65-idempotency)无写重放，不重新执行业务状态变更。

当前没有 SMART/resource scope、标准 Patient compartment 或通用字段策略引擎。Agent Capability Grant 是 ClinMesh task authority，不等同于通用 delegation grant；未来引入标准 scope 或字段策略时只能继续收窄以上权限。

人类医院岗位由 `RoleCode` 定义，覆盖 11 个岗位：`registrar`、`outpatient-doctor`、`triage-nurse`、`pharmacist`、`cashier`、`inpatient-doctor`、`ward-nurse`、`medical-records`、`medical-insurance`、`followup-nurse` 与 `administrator`（其中 `followup-nurse` 在 `sandbox` 预置合成账号 `followup@demo.clinmesh.local` 并经预哈希零运行时 `scrypt` 播种，仅在 `longitudinal-care` 启用时开放诊间拉起分流至 `/care-operations`、导航入口与职工创建下拉，且始终被隔离在门诊/住院单元池与临床签批之外）。非人类系统主体使用与 `RoleCode` 分立的系统角色枚举（`system-background`、`lis-system`、`ris-system`、`pathology-system`、`previsit-intake-system`、`followup-care-system`、`patient-channel-system`），通过 `ActorContext.actorKind`（`'human' | 'agent' | 'system'`，省略时默认为 `'human'`）区分主体类别；当前工作区安装与迁移回填为每个工作区落库后台与检验、放射、病理、诊前直入、随访、患者通道七个 `workspace_actor(kind = 'system')` 主体（`actor-system-background`、`actor-lis-system`、`actor-ris-system`、`actor-pathology-system`、`actor-previsit-intake-system`、`system:followup`、`system:patient-channel`），其中 `actor-system-background` 承担内核入站可靠性管线分派与受控后台入站处理。

只有 `administrator` 能 reset Scenario、管理 Agent Client/Grant、触发入站补拉／死信处置或发起检验、放射与病理报告更正；报告更正直接以管理员本人及 `administrator` 角色执行并落库 `Provenance`、审计记录与命令回执（管理员可按本人身份查询该回执），不再改写为系统角色。`actor-system-background`、`lis-system`、`ris-system`、`pathology-system` 与 `previsit-intake-system` 等受控系统执行者不具有交互式登录、`PractitionerRole` 绑定或任意患者搜索能力；后台自动医技回报、入站数据流分派与外部同步门诊直入接诊（`outpatient.case.direct-intake`）等允许的系统操作必须经身份层显式系统主体入口校验 `workspace_actor` 中存在且满足 `kind = 'system'`、`status = 'active'` 及进程内操作与资源白名单，越权或未激活主体确定性拒绝。请求正文不能声明系统角色或提交任意 FHIR 内容。内置 `Clinician Assistant` 继承当前已登录人类岗位并受硬黑名单（`AGENT_HARD_BLACKLIST_RULES` 动态同步 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`）与高危确认红线约束，任务 Agent 通过一个 Grant 承担现有单一 Practitioner Role；两者都不新增医院岗位代码。住院医生、病区护士、病案人员与医保办按[住院与手术流程](inpatient-workflows.md)参与当前闭环；完整库存、财务交账和独立审计员等尚未实现的岗位不进入 seed、导航或授权矩阵。

### 照护团队与请求级执业岗位

岗位权限与患者责任范围必须同时满足。`identity` 在业务生命周期事务内维护 `care_team_assignment`；门诊显式转交同步更新主诊责任，交接只读窗口为 72 小时，不转让原签名。随访护士（`followup-nurse`）不因团队成员身份获得医生签署权。

`ACCESS_JUDGMENT_PORT` 分层核对系统主体范围、管理员隔离、个人责任、科室或病区单元池与业务模块贡献的关联任务，分别裁决读、写和认领。管理员不因管理权限获得全院临床读写权。列表先用 SQL 限定范围再排序、分页与统计；FHIR 读取、检索、历史和关联展开遵守同一范围，越界单资源读取返回 404。外围临床数据面同样强制接入 `ACCESS_JUDGMENT_PORT`：绑定病例／患者的 `/api/artifacts*`（列表按可读过滤并修正总数与分页，详情／导出／版本要求读权限，新建／更新／恢复要求写权限）、非管理员访问 `/api/sim/v1/synthetic-cases/:caseId*`（移除 `registrar`，仅放行当前有权读取对应物化主体的临床岗位）、`POST /api/agents/sessions` 与 `POST /api/agents/side-question` 临床主体绑定、`GET /api/his/v1/patients/:patientId/clinical-fact-ledger` 的非患者主体参数（同步校验归属 422 与主体读权限 403）以及 `POST /api/data/v1/lakehouse/research/export.csv` 的服务端患者检索均按同一照护团队边界裁决，无权返回 403 `ROLE_NOT_ALLOWED` 或仅导出当前可读患者。

### 科室值班与备班

`identity` 的 `duty_roster_entry` 是按 Workspace/Epoch 隔离的权威排班记录。`admin.duty-roster.list`、`set`、`revoke` 仅允许人类管理员，全部列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`。查询为 `mode: 'query'`、`risk: 'read'`；设置与撤销为 `mode: 'command'`、`risk: 'write'`，经共享 Command 同事务写入排班、审计和幂等回执。院务排班沿用功能级模型配额管理的普通写入分级，不属于不可逆的临床或财务提交；三项操作均不触发高危确认，CLI 不要求 `--yes`。人类专属黑名单决定智能体不可调用，确认仅由目录中的 `risk: 'high-risk-write'` 决定。CLI 用法见[管理员 Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md#科室值班与备班admin-duty-roster)。

目标须为生效门诊医生岗位，科室须为有效科室组织，允许覆盖岗位所属组织以外的科室。窗口使用业务时钟 UTC 毫秒格式，按 `[startsAt, endsAt)` 生效；单条不超过 7 天，结束早于当前业务时间或格式、先后顺序不合法时返回 `422 DUTY_ROSTER_WINDOW_INVALID`。撤销保留人、时间与原因，重复撤销返回首次结果；设置与撤销的原幂等回执在窗口或目标状态后续变化后仍可恢复。列表按科室、岗位、类型及相交时间范围过滤，并分页返回过期与撤销记录。

值班 `on-duty` 在窗口内增加记录科室的检查结果闭环、照护计划和患者主体单元池读取、认领与患者级只读，写入仍须先成为个人成员。窗口结束或撤销即失效。备班 `backup` 不增加单元池访问，只在具体事项接手后通过照护团队获得权限；两种排班均不改变门诊与住院池访问。所有时间窗条件下推 SQL，患者级值班覆盖合并至所属科室池查询。`DUTY_ROSTER_PORT` 仅提供按工作区、Epoch、科室和 UTC 毫秒业务时点的进程内窄读取：`findBackup` 返回一条生效备班，`listOnDuty` 返回全部生效 `on-duty` 记录（含执业岗位编号），均按左闭右开窗口过滤撤销及窗外记录，使用科室时间窗索引，并按开始时间、设置时间、记录编号升序稳定排序；备班取第一条，无匹配时分别返回空值或空数组。值班名单读取不新增公开任意岗位查询，也不改变患者或主体访问权限。取舍见[值班时间窗与备班查找决策](../decisions/implemented/architecture/2026-12-10-duty-roster-window-and-backup-lookup.md)。

### 字段级边界

- Synthetic Patient Profile 保存明确标记为合成的身份证号、电话、邮箱、地址和保险展示文本；只有管理员详情接口返回完整 Profile，患者库列表不返回联系方式。Profile 物化后，普通岗位仍只通过岗位读模型或现有 FHIR Patient 权限读取完成业务所需字段，保险展示文本不是医保凭证且不参与结算。
- 每个岗位使用独立的窄响应 schema，只返回完成当前工作所需字段；内置 `Clinician Assistant` 严格受当前岗位授权与硬黑名单约束（屏蔽 `[data-agent-hidden]` 与 `[data-agent-secret]`），Agent CLI 复用岗位 DTO，不增加跨岗位聚合响应。
- 普通岗位不能读取 session secret、外部原始凭证、Case Truth、Brief answer points 或其他 Scenario 私有状态。
- read-only/hidden 边界由服务端路由和 Repository 强制，不能只靠前端隐藏。
- 当前没有 break-glass；未来模拟时必须使用独立 Command、理由、短有效期和高等级审计。

### 8 项部署策略、服务端加密凭据与能力矩阵

v2 运行装配配置（`.data/runtime-assembly.json`，`schemaVersion: 2`）支持可选 `deploymentPolicy` 字段统一管控 8 项外发与凭据边界：`external-llm`（调用院外大模型）、`cloud-and-browser-voice`（云语音与浏览器内置语音识别）、`remote-distribution`（远端分发推送与拉取）、`local-file-export`（导出到本机文件，支持 `localFileExportAllowedRoles` 按角色例外白名单）、`plugin-write-business-db`（插件把数据写出业务库）、`byok-model-keys`（自带模型密钥 BYOK）、`local-cli-credentials`（读取本机命令行工具凭证）、`external-agent-grants`（签发外部智能体授权）。缺省时按运行世界应用默认策略：`live` 全部关闭；`sandbox` 全部开启，其中 `local-cli-credentials` 仅在开发模式下默认开启。

管理员人类可通过 HIS Operation Catalog 的 `admin.deployment-policy.read`（`GET /api/his/v1/admin/deployment-policy`）与 `admin.deployment-policy.update`（`PUT /api/his/v1/admin/deployment-policy`，`risk: 'high-risk-write'`、`identities: ['human']`、`roles: ['administrator']`、`idempotency: 'required'`）读取与修改策略，写入经 `CommandExecutor` 留存审计并持久化到 `runtime-assembly.json`；`PUT /api/assembly/v1/profile` 保存模块装配时会保留既有 `deploymentPolicy`。策略关闭时服务端返回确定性错误 `403 DEPLOYMENT_POLICY_DISABLED`，前端界面展示“已被部署策略关闭”并禁用对应入口（包括在 `cloud-and-browser-voice` 关闭时同时拦截阿里云百炼云语音与浏览器内置 `SpeechRecognition`/`speechSynthesis`）；关闭 `external-llm` 时仍允许访问服务端登记的院内推理端点（`CLINMESH_ON_PREM_LLM_ENDPOINTS`），同时由共享 L0 内核位运算 IP 守卫（`ip-address-guard.ts`）与 `ByokSsrfGuard` 联合防御私网越权、云元数据与 IPv6 内嵌 IPv4 绕过。

部署策略守卫持有推理、识别、语音三类服务端端点。模块按类别和编号解析端点，校验以 URL 源和路径段前缀为界。客户端提交的推理地址走独立的 DNS 和重定向守卫。服务端白名单仅供服务端选定的目标使用。当部署显式开启 `NODE_USE_ENV_PROXY=1` 时，`ByokSsrfGuard`（大模型、预问诊、视觉识别与连通性测试）与百炼云语音 WebSocket（`connectDashScopeWebSocket`）通过共享 L0 出口代理模块（`outbound-proxy.ts`）按 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`（合并大小写）经 `http://` 或 `https://` 代理（含 `CONNECT` 隧道）访问经策略放行的公网目标；命中 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS`、服务端登记院内端点或 `NO_PROXY` 的请求及院内只读探测始终直连。派发代理前须先通过 URL 守卫、部署策略与本地 DNS 全公网 IP 前置校验（阻断回环、私网、链路本地、云元数据及 `198.18.0.0/15` 保留/Fake-IP 段），并继续强制 `redirect: 'manual'` 逐跳复查与跨源剥离认证头；代理地址非法、使用非 HTTP(S) 协议或代理不可达时严格 fail-closed（返回 `502 OUTBOUND_PROXY_INVALID` / `OUTBOUND_PROXY_FAILED` 或 `VOICE_UPSTREAM_FAILED`），绝不静默回退直连且全面脱敏代理凭据（代理宿主机侧仍须配置独立出口 ACL 限制代理本身访问内网）。配置变量与 HTTP 拒绝语义见[服务端端点登记](../guides/deployment.md#服务端端点登记)与[公网出口代理与沙箱凭据主密钥匹配决策](../decisions/implemented/architecture/2026-12-28-outbound-env-proxy-and-sandbox-credential-key.md)。

院内接入评估只读接口探测（`admin.integration-assessment.probe`）同样受服务端端点白名单（`CLINMESH_INTEGRATION_PROBE_ENDPOINTS` / `CLINMESH_ON_PREM_LLM_ENDPOINTS`）、共享位运算 SSRF 守卫（覆盖 `169.254.0.0/16`、`0.0.0.0/8`、`100.64.0.0/10`、`::/128`、`fe80::/10`、`fec0::/10`、`ff00::/8` 及 `::ffff:0:0/96`、`::0:0/96`、`64:ff9b::/96`、`2002::/16` 等全部内嵌 IPv4 禁段）与 `DeploymentPolicyGuard` 双重约束：仅允许无请求体 `GET`/`HEAD`、拒绝敏感查询参数名、在全部重定向跳共享总超时预算并剥离持久化观察 URL 的查询串；院内私网 FQDN（非 IP 字面量）须同步登记于 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 以通过私网域名判定与 DNS 重绑定校验。此外，全量 10 项高敏纯人类／系统专属操作（`admin.integration-assessment.confirm`、`catalog.concept-mappings.{approve,reject,deprecate}`、`evidence.external-report.ingest`、`evidence.finding-link.{record,revoke}`、`identity.staff-account.create`、`inbound.dead-letter.discard`、`outpatient.case.direct-intake`）均列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 彻底阻断所有 Agent Grant（含 `sandbox` `evaluation`）与内置助手，详见[院内接入评估清单与只读探测指南](../guides/integration-assessment.md)与[院内接入评估清单、只读接口探测与共享 IP SSRF 守卫决策](../decisions/implemented/architecture/2026-12-08-integration-assessment-checklist-and-readonly-prober.md)。

浏览器不再在 `localStorage` 或 `sessionStorage` 存放模型或语音 API Key，前端升级启动时自动清除旧存储中的历史密钥。前端录入的个人模型/语音密钥通过 `/api/settings/v1/credentials/*` 提交到服务端独立加密凭据文件（默认 `.data/server-credentials.enc.json`，AES-256-GCM，独立于业务 SQLite 与 `runtime-assembly.json`），日志、遥测与错误信息绝不泄露明文密钥。主密钥由 `CLINMESH_CREDENTIAL_MASTER_KEY` 提供。本地源码开发启动将缺失的主密钥生成并持久化到 `.data/development.env`。`sandbox` 模式下未显式提供主密钥时（含 `dev` 与生产构建 `start` 切换），服务端按现有 `server-credentials.enc.json` 的 `activeKeyVersion` 统一在 `.data/development.env`（仅读取主密钥）与 `.data/.dev-credential-master-key` 之间匹配复用正确密钥；若已有密文文件与候选密钥均不匹配，则拒绝静默生成新密钥并返回 `CREDENTIAL_MASTER_KEY_MISMATCH`，仅在全新空沙箱目录内自动生成 `.dev-credential-master-key`（权限 `0600`）。`live` 完全忽略上述本地文件，缺失显式主密钥时拒绝启动需要解密的模块（`CREDENTIAL_MASTER_KEY_REQUIRED`）。轮换主密钥时同时提供 `CLINMESH_CREDENTIAL_MASTER_KEY`（新密钥，负责所有新写入）与 `CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS`（旧密钥，按条目 `keyVersion` 解密旧数据），并执行 `pnpm credentials:reencrypt` 全量重加密后移除旧密钥；主密钥与密文不匹配时返回确定性错误 `CREDENTIAL_MASTER_KEY_MISMATCH`，绝不静默丢弃既有凭据。

`GET /api/assembly/v1/capabilities` 对全体已登录职工返回最小只读能力矩阵 `{ items, plugins, deploymentPolicy, launchSignature }`：`items` 保留 11 项业务端口并支持可选 `syncStatus`（`'ok' | 'interrupted'`），`plugins` 动态由模块目录中 `tier: 'optional'` 的条目生成，`deploymentPolicy` 返回当前角色的 8 项策略生效态，`launchSignature` 实时反映 `identity.getLaunchSignatureMode()`（`'disabled' | 'asymmetric' | 'hmac-degraded'`），全程不暴露任何配置细节或密钥。

### Provenance、AuditEvent 和日志

Audit Event、Provenance、Action Trace 和应用日志职责分开：Provenance 记录某个资源版本由谁、代表谁、通过什么活动生成；AuditEvent 记录谁在何时访问或操作了什么及结果；Action Trace 记录某个 Scenario Run 的观察、Command 尝试、结果和 Effect 顺序，用于重放与过程分析；应用日志用于排障和性能，不承载完整医疗审计。

`audit_log` 是权威 append-only 事件表，FHIR AuditEvent 是只读投影。当前日志包含 Workspace/Epoch、sequence、previous hash、current hash、real timestamp、Actor、Practitioner、Practitioner Role、role code、Scenario Run ID、operation、success/failed outcome 和规范化 request hash。

Command Effect 引用和版本保存在 `command_effect` 与 Action Trace；AuditEvent 投影把 Effect 映射为 entity。门诊退款账、住院首次资金账及后续财务差异读取通过同一审计链记录成功与进入业务授权边界后的拒绝，只保存查询引用的 hash，不保存账目正文；读取审计不参与业务账目指纹或金额计算。其他普通读取，以及 duration、request ID、organization/location 字段、客户端、delegator 或错误码当前不进入审计，也没有审计查询 UI。新增这些能力前不能宣称完整医疗审计覆盖。

内置 `Clinician Assistant` 的只读查询与草稿编辑不伪装成 `AuditEvent`，其对话与工具过程保存在 `pi-durable` 会话存储中供 Context Inspector 查看。当助手触发后端正式 `Command`（高危写入须经登录人类一键审批后执行）时，统一经共享 `CommandExecutor` 留存既有 `requestId`、`auditId`、`AuditEvent` 与 `Action Trace`，不复制 Command 状态机。

`audit_head(workspace_id, epoch, audit_domain, sequence, hash, version)` 通过条件更新推进，sequence 唯一。并发冲突使整个关键业务事务回滚，服务端重新读取 head 并有界重试；禁止两个事件共享父 hash。若该成本不可接受，则取消线性链承诺，只保留独立不可变事件 hash，不能接受静默分叉。

CommandExecutor 覆盖成功 Command 和进入执行边界后的失败尝试，包括 direct start 与 reset/replay；在 active Epoch 校验前被 HTTP 层拒绝的认证、CSRF 或输入解析错误当前不写 `audit_log`。审计按 Epoch 保留，不随 reset 删除。

hash chain 只能提供防篡改线索，不能在单一管理员控制的 demo 环境中宣称正式防抵赖。关键写操作的审计必须与业务状态同事务提交；审计写失败则业务写失败。普通应用日志不得记录 token、密码、完整身份证、完整病历正文或原始医保凭证。

## 可靠性与性能边界

### 请求约束

- 所有列表分页；`_count` 和所有查询 limit 有硬上限。
- Bundle、transaction、operation 输入限制 entry 数和总字节数。
- 首期不接收 Binary 或附件；影像像素只读，按帧或不超过 2 MiB 的块读取。
- 报表使用预定义 SQL 和小结果集，不接受客户端提交任意聚合表达式。
- Command 的事务持续时间和数据库 statement 数设置预算，超出时拆短 Command 或移出首期。

### 一致性

- 单个 Command 的完整 dependency set、业务事实、FHIR current/history/search、Audit Event、Action Trace、receipt 和 outbox 在一个 SQLite 事务中强一致。
- 外部模拟器通过 outbox 最终一致；核心 FHIR 投影与领域状态、Search 索引与当前资源同事务强一致。
- 同一 SQLite 实例提供提交后的 read-after-write；Web Query 在 mutation 成功后精确失效并重新读取服务端事实。

### 失败语义

稳定区分六类失败：`validation`（输入或 profile 错误，不重试）、`authorization`（权限不足，不重试）、`conflict`（版本或状态冲突，重新读取后决定）、`transient`（数据库忙或模拟器临时失败，可有界重试）、`ambiguous`（外部结果未知，先查询/对账，禁止直接重做）和 `invariant`（违反医疗/财务/库存规则，不重试，需改变业务动作）。

### 可观测性

每个 HTTP 请求由 Server 生成不可由客户端指定的 correlation ID，并通过 `X-Correlation-Id` 响应头返回。HIS JSON 错误同时返回可选 `error.correlationId`；FHIR R5 保持标准 `OperationOutcome`，只通过响应头关联。未知异常返回稳定通用诊断，原始 message、stack、请求正文、查询内容和认证信息不进入响应或日志。Server 为未知请求异常和后台 dispatch failure 输出结构化 stderr 记录，字段限制为时间、受控 scope、HTTP method、匹配 route template、correlation ID 和内建错误类别；非内建错误名统一记录为 `UnknownError`。

成功 Command 响应返回 `requestId` 和 `auditId`，持久表通过 Workspace/Epoch、Scenario Run、idempotency key、Audit ID、Action Trace ID 和 outbox event ID 建立关联。内置临床助手的高危审批记录与提交的正式 Command 通过同一 `requestId` 与 `auditId` 衔接。CLI 在结构化错误中保留服务端 correlation ID，但该 ID 不表示 Command 已经提交，写操作的恢复仍以 idempotency key、ambiguous outcome 和 receipt 为准。`/api/health` 只报告服务状态与 FHIR 版本。

服务端内核已落地 `ClinMeshTelemetry`（OpenTelemetry JS 手工埋点 + Pino 结构化脱敏日志 + `ClinMeshMetricsRegistry` Prometheus 低基数指标），覆盖 HTTP 入口、`CommandExecutor`、`SqliteUnitOfWork`、`OutboxDispatcher`、内核入站可靠性管线、全部 11 类院内集成窄端口（在 `PortRegistry` `transformOnRegister` 边界零侵入统一包裹并透传 `accessLevel`）与 `agent-runtime` 推理／工具调用；OTLP/HTTP 追踪导出默认关闭，仅在显式配置 `CLINMESH_OTEL_EXPORTER_OTLP_ENABLED=true` 与 `CLINMESH_OTEL_EXPORTER_OTLP_ENDPOINT`（辅以 `CLINMESH_OTEL_EXPORTER_OTLP_TIMEOUT_MS`、`CLINMESH_OTEL_SERVICE_NAME`、`CLINMESH_LOG_LEVEL`）时开启。Prometheus `/metrics` 仅由独立监听器 `startMetricsServer` 提供（受 `CLINMESH_METRICS_ENABLED` 控制，默认绑定 `CLINMESH_METRICS_HOST=127.0.0.1`、`CLINMESH_METRICS_PORT=9464`，严禁与 `CLINMESH_PORT` 同端口），主业务服务端口对 `/metrics` 与 `/metrics/*` 确定返回 `404`；当前不内置管理监控仪表盘，独立 performance runner（`pnpm perf:ci`）持续在临时 sandbox 输出分位数、SQL/存储与 Trace 基线并断言打开患者热路径大模型调用次数为 `0`。所有日志、Span 属性与指标标签均经集中白名单过滤（`telemetry-attributes.ts`）与正则脱敏，绝不记录原始 `error.message`、堆栈、患者姓名、身份信息、完整病历正文、提示词、模型输出、死信原始负载或任何密钥／token（含 `Bearer`/`Basic`、`sk-`、`AIza`、JWT、`cma_`、`cmact_` 与 `activationCode`）。详见[OpenTelemetry 埋点与独立指标监听器决策记录](../decisions/implemented/architecture/2026-12-08-opentelemetry-instrumentation-and-metrics-listener.md)。

### 会话恢复隔离

live 会话在任何持久任务恢复前，先等待主库执行中变更与免审批提议恢复，再经 owning 读取端口核对完整引用、工作区／Epoch、患者和主体／岗位绑定。非法或缺少完整性证据的元数据、缺对象、归属错配及无法从原回执补齐的收集意图会产生持久不可恢复状态；其模型、工具、UI 信号、审批和后台父子任务均保持隔离。历史读取遵循既有身份和会话所有权，重新登录不能解除隔离；委托登录过期与岗位停用仍由既有实时鉴权处理，不被当作临床对象丢失。现有临床入口仅提供新建对话，不显示备份文件或内部恢复诊断，详见[Agent 会话恢复合同](agent-integration.md#内置临床助手运行时pi-durable)。

### 模型用量查询

已认证成员跨 Epoch 可读本 Workspace 的模型用量总览、统一价表与保留期设置，但不接受客户端指定 Workspace、Epoch 或角色，普通成员的部署政策字段固定为 `null`。请求明细与病例／任务／阶段下钻在 SQL 中强制校验当前责任关系：内置临床助手（`clinician_assistant`、`clinician_assistant_compaction`、`clinician_assistant_side_chat`）与连通性探测（`provider_connection_test`）在非管理员视图中统一且严格按 `actorId` 隔离（本人可查活动 Epoch 下自己发起的无病例与绑定病例调用，同病例／同病区下不可读取他人私人助手记录）；其余临床任务中，门诊医生限活动 Epoch `outpatient_case_responsibility` 病例，住院医生与病区护士限活动 Epoch 当前责任科室与病区的住院检验、DRG 建议及核验，病案人员仅限当前 Epoch 有真实住院归属的 DRG 建议与核验明细，行政人设与目录补全仅管理员可读；单纯管理员汇总权限不授予 DRG 病例或任务下钻，无权或不存在的请求／病例统一返回 404。

策略更新（开关、三项额度、自动重试、保留天数）及留存明细的 `reconcile`／`reprice` 仅向当前有效管理员开放，要求 `assertTrustedMutation` 可信 Origin、幂等键与 `expectedVersion`／`expectedRevision`，经共享 Command 同事务写审计与回执；DRG 明细核对与补算须同时具备管理员资格与当前住院读取岗位，每次回放旧回执前重新校验当前资格与病例范围，依据不得含患者正文或凭证，且 Workspace 无法放宽部署总上限（见[部署指南](../guides/deployment.md#模型用量)）。逐次记账、计量预占、核对补算与保留期压缩的状态机见[模型调用账本](storage.md#910-模型调用账本)与[明细保留与长期汇总](storage.md#明细保留与长期汇总)。
