# 检验、检查与报告

本文定义检验、放射、病理会诊与无像素功能检查四类医技业务的共享申请生命周期内核、标本送检与真值换算、门诊预付费应收与执行放行门禁、各模态报告发布闭环、连续报告阅读与集中已阅、以及受控不可变报告修订合同。门诊完诊“必要报告已阅”门禁见[门诊业务流程](outpatient-workflows.md#主接诊责任与七项完诊门禁)，住院转科与出院在途检查门禁见[住院与手术流程](inpatient-workflows.md)，收退款与医保分摊见[收费、结算与医保](billing-and-insurance.md)。

## 外院资料原件

患者从[诊前入口](security-and-reliability.md#患者通道认证)提交的外院资料由 `clinical-evidence` 创建 R5 `DocumentReference`，标示患者来源和未核对状态。补件创建独立文档，`relatesTo` 指向被补充的确切历史版本。上传不会生成本院报告、观察、检验结果或医嘱。

当前接诊责任医生在中部可移动的资料浮窗按本次挂号检视。`evidence.document.list` 只列元数据。每次打开原件时，独立二进制接口重新校验人类身份、岗位、当前责任、病例、患者、挂号、版本和对象完整性。原件沿用列表的岗位权限，以 `evidence.document.original` 单独审计读取成功、岗位或责任拒绝、版本冲突和对象不可用。`evidence.document.archive` 按确切版本忽略归档，保留旧版本并将新版本标为 `superseded`。

`evidence.document.review` 由责任医生本人对照原件，手工核验血脂四项或血清肌酐。采信时须提供有效报告日期、页码、数值和允许的单位。系统核对患者、挂号、文档版本和上一条采信事实。更正产生替代记录，登记与核验同事务提交。忽略一次录入保留既有事实。原件过期、已补件或版本冲突须重新核对。外院资料保留来源，未经采信的值不进入正式计算。上述目录操作均拒绝 Agent Grant，CLI 不传输原件。

## 医生认领、异常随访与外送追踪

门诊医生通过「检查结果闭环」办理。`longitudinal.closure.claim-orphan` 同事务核对患者读取权和当前未关联的入站回执，创建 `orphan-unmatched`、主诊责任和报告关联。已认领报告的后续版本沿用原闭环，不再参与孤儿分页、计数或申请补链。回执保留原申请字段，认领不会伪造申请。未匹配、已取消和录入错误的报告不能认领。

重复入站、迟到版本和历史查询按当前认领及撤回状态标记 `orphanQueued`。只有未被取代的有效回执可进入孤儿队列。重放同一命令键仍返回首次命令结果。

外送签发完诊后只允许恢复已提交的回执。原责任医生须在当前工作区和 Epoch 以原岗位、原输入、原幂等键重试，并保有该患者原门诊病例的个人责任读取权。交接临时只读权不能用于恢复。新签发仍要求在诊且具备本人写权限。

`longitudinal.closure.issue-external` 由在诊门诊责任医生签发院外检查或操作，以患者和单号去重，建立 `external-procedure-tracking`，回报复用医院申请单号匹配。完诊后，在途和外送的正式报告按相同规则判定异常。结构化结果的 `H/L/A` 触发高优先级随访，`HH/LL/AA` 触发急件。急件截止为业务时钟起算两小时，高优先级截止为医院当日末，常规无截止。

责任医生通过 `longitudinal.closure.abnormal-followup` 指定当前报告与版本。已建环时传 `closureId`，未建环的本院报告传 `serviceRequestId`。后者核对原门诊责任、患者、申请与当前正式报告的版本和就诊归属。手动判定与自动触发按患者和报告版本共用一个 `abnormal-followup`，原闭环继续跟进未回申请。

同患者、同报告、同版本的原闭环与异常随访共享医生本人核对的证据。两边分别签批放行、告知和处置。更正时，在同一事务内逐环撤回引用受影响版本的说明，恢复各自的责任与待签批变更，记录每个 `Task` 的新版本。只有异常随访的院内报告也按此规则处理。

## 四类医技共享申请生命周期内核

检验（`laboratory`）、放射（`imaging`）、病理会诊（`pathology`）与无像素功能检查（`examination`）统一构建在同一个申请生命周期内核之上。正式申请共用一张领域申请表并以开放类型列区分模态；扩展新模态仅需新增类型适配器与专属明细表，不重建申请主表与关联引用。

内核统一维护领域状态机（`issued` -> `accepted` -> `in-progress` -> `reported` -> `acknowledged`，以及 `cancelled` 与 `generation-failed`）、预期版本（CAS）、幂等回执、`AuditEvent` 与 `Action Trace`；各模态策略仅负责提供自身的 outbox 事件、受控系统执行者与报告资源组装。FHIR R5 `ServiceRequest`、`Specimen`、`Observation`、`ImagingStudy` 与 `DiagnosticReport` 各自维护标准生命周期，不把报告修订覆盖到旧资源上。“同一就诊／住院对同一服务同时只能存在一条进行中申请”的互斥约束覆盖全部四类申请，跨模态调用另一类型的操作接口统一返回确定性业务冲突。

## 门诊检查操作入口

门诊四类检查统一显示“待执行、检查中、待查看、已查看待复核、已复核、未出结果、已取消”；`issued` 与 `accepted` 同为待执行，不更改服务端生命周期。取消／重试默认在记录行内提供条件按钮；当前患者当前就诊对同一操作至少两项有资格时，在“更多”进入多选，选中后显示紧凑操作条。人工核对冻结集合后逐项执行，重读所属患者与就诊、申请版本、Task／ServiceRequest 版本及费用资格，逐项保留成功、确定失败或未知结果；未知时停发并按原回执恢复。离开该患者或就诊清空勾选，恢复不自动续发余项，不提供跨患者批量入口。

门诊报告统一由[报告阅读窗口](#门诊与住院连续阅读及集中已阅)呈现。启用影像或切片阅片器时，当前版本须由当前实例成功显示才记录查看。读取失败、素材不可用或卸载后，旧实例的迟到回调无效。

## 门诊与住院检验申请及标本送检

### 门诊开立与住院护士送检门禁

门诊病例使用独立的病例级草稿聚合（如 `laboratory_request_state`）维护单调递增草稿版本，以 `Encounter` 与草稿预期版本做 CAS 更新；尚未分配主接诊医生的 `awaiting-doctor` 病例必须先完成接诊责任绑定，才开放医技草稿与正式开立。现代 `Consultation` 门诊病例在门禁前允许保存或删除四类医技草稿及应用专病组套预填，但正式开立（含单项 Command 与临床变更签批）统一要求先完成首版结构化病历正式电子签名与有效主诊断确认（分别返回 `CLINICAL_DOCUMENT_UNSIGNED` 与 `DIAGNOSIS_UNCONFIRMED`，见[门诊业务流程](outpatient-workflows.md#专科动态病史策略与不可变文书签署修订)）。保存草稿读取当前启用且允许医生开立的 `Hospital Service` 冻结服务与报告定义快照，正式开立重验相同服务身份与版本（直接提交底层 Reference Concept ID 返回目录冲突），创建 `ServiceRequest.status=active` 与 `Task.status=requested`（`focus` 指向该 `ServiceRequest`），开立动作本身不推进门诊 `Encounter` 状态。

住院医技由 `InpatientInvestigations` 适配同一申请内核（严禁住院病例绕行门诊公开接口）：开立通过本次入院登记固定的私有 `source_case_id` 定位同 Epoch 的真实 `Synthetic Case` 解析真值，无合成来源的手工建档患者明确拒绝开立而不以正常值兜底；正式生成的 `ServiceRequest`、`Specimen`、`Observation`、`ImagingStudy` 与 `DiagnosticReport` 均归属当前住院 `Encounter`。`inpatient.investigation.issue`（v5）支持可选 `surgeryExecutionId`，在写事务内校验该执行 ID 属于本次住院已完成的 `Procedure` 后落库 `inpatient_postoperative_investigation`，在创建 FHIR `ServiceRequest` 时写入 `supportingInfo: [{ reference: { reference: 'Procedure/<id>' } }]` 并在住院检验、功能检查与放射读模型中投影该关联。住院目录明确区分“可开展”、“尚未开展”与“未计价”：门诊与住院国内核心检验（覆盖 `laboratory-cn` 全部 15 个常用检验组合与全部原子检验项目，含高敏肌钙蛋白 `hs-cTnI`）按精确 `system + version + code` 对齐共享合成价目表，未声明有效住院价格的项目禁止开立；检验服务同时在目录配置与申请快照中携带结构化采血管容器元数据 `specimenContainer`（管帽颜色、容器规格、标本类别、采集混匀要求与可合管标记 `mergeable`），并在住院检查目录中投影组合标记、细项数与专科分类（含 PCI 术前常规单项分类），与跨模态临床路径专病组套 `Order Set Template` 保持职责正交。申请开立时冻结服务版本、住院价目与 `execution-completed` 计费触发点，仅在首次报告完成时于同一事务计收一次住院费（报告修订不重收，患者已出区或已结算后拒绝补入账）。

住院检验与检查不设门诊预付费门禁，但增设病区护士标本／检查送检门禁：住院医生按分类筛选或整类加入的项目保存为服务端待签批医嘱组，每项检查独立成组，经统一预演与签批后仅生成待送检的 `issued` 申请；当前责任病区护士在送检工作台按 `specimenContainer` 将当前可送检且允许合管的 `laboratory` 申请自动聚类为采血管卡片（如紫头 EDTA-K2 全血、黄头促凝血清、蓝头 1:9 枸橼酸钠抗凝血浆、黑头 1:4 血沉管与清洁尿管；混合标本与特殊体液保持单卡独立核对，非采血功能检查与放射检查并列独立卡片，已送检或已取消历史申请绝不混入待采血管），整管核对勾选至多 20 项底层申请后，仍逐项调用既有 `inpatient.investigation.send`（校验申请、`ServiceRequest` 与 `Task` 版本并绑定各自幂等键），记录送检人与时间后才排入受理 outbox，完整保留单项冲突隔离与断网原回执恢复（取舍见[住院检验分类快捷开立与护士按采血管合管送检决策](../decisions/implemented/architecture/2026-11-24-inpatient-lab-catalog-and-specimen-tube-dispatch.md)）。晚到受理事件重验未取消状态及同一住院的 `sent` 送检关联，缺失送检关联一律拒绝执行。

### 受控 LIS 执行、真值单位换算与失败关闭边界

进入受理队列的检验申请由持久 outbox 经身份层显式系统主体入口校验 `actor-lis-system`（`workspace_actor.kind = 'system'`、`status = 'active'` 及进程内操作与资源白名单）并以受控系统角色 `lis-system` 依次将申请与执行 `Task` 推进至 `accepted` 与 `in-progress`（审计记录与 `Provenance` 均按对应系统主体与系统角色落库；放射与病理分别经 `actor-ris-system` / `ris-system` 与 `actor-pathology-system` / `pathology-system` 遵循同一规则）。报告执行器对暂时性故障或可恢复输出异常执行最多三次有界尝试（前两次保持 `in-progress`，第三次写入 `generation-failed`）；病例精确真值与报告定义单位不兼容或缺少必要结果底账属于确定性错误，首次即写入 `generation-failed` 且拒绝人工重试（可恢复故障允许原责任医生在冻结服务与报告定义上发起新的一轮三次尝试）。

检验发布基线支持成人参考范围与定量危急值阈值判定（报告叶子节点输出可选布尔 `critical` 供界面紧凑标记“危急值”，同时保持标准三态 `interpretation` 不变），并对 `Case Truth` 执行受控确定性单位换算，无法精确换算时严格失败关闭而不猜测数值。执行成功后在同一事务原子创建一份 `Specimen`、每个报告叶子一条 `Observation`、一份 `DiagnosticReport` 与 `Provenance`，完成 `ServiceRequest`、执行 `Task` 与领域申请；重复 outbox 投递幂等返回已关联快照，报告读模型始终从已签发 FHIR 资源还原而不依赖当前目录模板重建。服务发布与换算边界见[实验室服务发布与基线决策](../decisions/implemented/architecture/2026-09-01-laboratory-service-publication.md)与[检验真值单位换算决策](../decisions/implemented/bug-fix/2026-10-16-laboratory-truth-unit-conversion.md)。

## 门诊独立检查的应收与执行门禁

### 预付费冻结、逐项确认与首次放行快照

门诊检验、放射、病理会诊与无像素功能检查正式开立统一采用持久化的 `prepaid-v1` 预付费策略（历史存量无计费记录兼容保留 `legacy-unbilled`，不追溯补收）：在同一共享 Command 事务内原子创建 `ServiceRequest`、执行 `Task`、正式申请与唯一原 `ChargeItem` / `Charge Record`，冻结服务身份与版本、门诊价目版本、整数分单价、币种、计价单位与生效日期（每次申请数量固定为 1：检验按根组合／单项计价而不对叶子成员重复收费，病理按单次既往切片会诊计价）。缺价、零占位价或未到生效期的项目允许保存草稿但硬性阻止正式开立，草稿保存后服务或价目变更须重新保存审阅；正式开立后的目录改价、报告更正或失败重试均不改写原冻结价目。

门诊页内可变表格（及病理会诊弹窗）与准备清单支持在各模态内连续加入最多 8 项（人工草稿与 Agent 建议共用同一待开清单，医院默认检验发布策略 `clinmesh-laboratory-defaults-v5` 为门诊检验提供 5 项默认适应证且首项默认为 `clinical-evaluation`，AI 建议绑定与手动补选选定检验项目且允许 `clinical-evaluation` 时自动默认回退，检验建议接口按建议服务 ID 派生最多 8 项当前医院目录与价目投影 `laboratoryServices`）：提交确认统一要求携带审阅快照 `reviewedService`（含服务 `id`、`version` 与完整 `outpatientBilling`，缺价显式为 `null`），严禁在提交瞬间静默替换为最新目录价。外层统一核验医生身份与 Agent 建议代次／资料指纹（过期整批拒绝），随后对每项在独立 SQLite savepoint 内校验当前目录价目并落库申请与费用：单项发生 `CATALOG_CONFLICT` 仅回滚该项并保留待办重审，其余合法项正常生效，按冻结顺序返回单份对齐回执；退出登录或网络中断后的原意图恢复遵循[准备临床确认决策](../decisions/implemented/architecture/2026-10-18-prepared-clinical-confirmation.md)与[连续办理私稿与逐项原回执恢复](clinical-workflows.md#连续办理私稿与逐项原回执恢复)。

临床 `issued` 状态与财务状态正交投影（`pending` 待缴费、`partial` 部分缴费、`ambiguous` 资金结果未知、`paid` 已满足放行、`cancelled` 已取消）：收费员收款、原支付恢复或医保待遇确认仅在“净实收加有效医保覆盖已足额覆盖净应收且无任何未知收退款”时按原 `ChargeItem` 排入受理队列；共享内核在受理事务内再次复验资金确定性与未取消状态，原子冻结包含原费用版本与资金依据的首次放行快照并写入 `accepted`。后续开始执行与失败重试均强制核验该有效首次放行快照，严禁仅凭队列事件绕过门禁；受理前撤销医保待遇退回待补收状态，受理后发生医保撤销或财务更正仅产生独立财务补收待办，保留首次放行快照而不回退或重复执行检查。计费策略与持久边界见[门诊独立检查计费与门禁决策](../decisions/implemented/architecture/2026-10-26-outpatient-investigation-billing.md)与[存储合同](storage.md#门诊独立检查计费策略)。

### 临床取消、批量重试与退款收敛门禁

| 原申请状态与资金条件 | 临床取消与账务结果 |
| --- | --- |
| `issued` 或无报告的 `generation-failed`，无未知资金且无有效医保分配 | 原负责医生可取消（`ServiceRequest=revoked`、`Task=cancelled`）；同一事务追加原费用剩余全额冲减并将 `ChargeItem` 标为不可计费，原申请、原应收与原收款保留；已产生的实收由收费员另行按原成功交易办理退款 |
| 上述可取消状态仍存在未知收款或未知退款 | 拒绝取消；收费员须先查询收敛原资金尝试后再重验 |
| 上述可取消状态仍存在有效医保分配 | 拒绝取消；收费员须先撤销原医保待遇后再取消 |
| `accepted`、`in-progress`、`reported` 或 `acknowledged` | 关闭普通临床取消；价目错误在放行前由医生取消重开，放行后仅走受控财务更正，既有执行与报告保留 |

住院支持集中取消待执行申请或集中重试可恢复的 `generation-failed` 申请（每次最多 20 项，取消与重试分立办理，逐项调用原单项 Command），默认行内提供条件按钮；当前患者、当前住院中符合相应动作资格的记录达到两项时，才在“更多”中提供多选入口，选中后显示紧凑操作条并由人确认。多选不跨患者或住院，切换身份、患者、住院或重新进入页面后清空选择，逐项快照版本校验、具体失败结果与原回执恢复继续保留；未知结果停止余项，恢复不会重复已完成操作。门诊在检验检查首屏的未完成清单逐行办理，「取消申请」「重试」只在该申请当前允许时出现，核对后调用同一单项 Command，响应未明时先按原幂等键查回执恢复。临床取消不授予医生直接退款权限，也不代表资金已退回；存在净实收或未知退款的已取消门诊申请继续保留在收费员“已缴”待办视图供办理原路退款，且在取消退款责任完全归零前保持当前 `Scenario Run` 为 `active`（不阻断医生完诊或药房发药）。

## 无像素功能检查、放射与病理闭环

### 无像素功能检查

功能检查以 `kind = 'examination'` 接入共享内核，提供本院常备的常规十二导联心电图（ECG：覆盖心律、心室率、PR/QRS/QTc 间期及前壁、下壁、侧壁导联组 ST-T 表现）与经胸超声心动图（TTE：覆盖 LVEF、左室舒张末期内径、节段室壁运动、瓣膜及舒张功能），使用独立的 `examination` 目录与操作集。门诊沿用预付费收齐放行，住院沿用护士送检后执行并在报告完成时入账。受控系统执行者经 outbox 生成包含检查方法、文字所见、诊断印象与结构化 `Observation` 的 `DiagnosticReport` 及 `Provenance`，不生成 `ImagingStudy`、波形流或图像像素，无需安装外部影像／切片素材即可完整运行。

甲状腺及颈部淋巴结彩色多普勒超声为门诊服务，由超声科执行，沿用预付费放行。仿真缺少预置结果时进入 `generation-failed`，返回 `INVESTIGATION_UNSUPPORTED`「本病例未预置该检查」。

ECG 与 TTE 结果生成优先消费病例完整的精确 `Case Truth`（仅存在部分精确指标时严格拒绝补造其余指标）；无精确真值时，仅当病例为普通成人 Synthea 病例、全部诊断与手术编码可经已知非心血管 SNOMED 白名单或非心血管 ICD-10 规则明确分类、且私有真值、可见既往史与本院正式临床记录均无任何心血管阳性冲突或异常心电／心超观测（同时校验 `Observation` 主值与 `component`）时，才生成确定性成人正常基线；存在阳性冲突、年龄不适用或单位无法判定时直接置为 `generation-failed`。生成结果冻结至 `Investigation Result Snapshot`，重试与相同临床证据的 Epoch 重放幂等复用同一快照。取舍见[无像素功能检查闭环决策](../decisions/implemented/architecture/2026-11-13-functional-examination-loop.md)。

### 放射检查阅片闭环

放射申请覆盖胸片与胸部 CT 平扫。放射服务为本院 `Hospital Service`，医生目录中的“已开展”状态在查询时由服务启用标志与本地对应检查影像素材就绪状态联合计算（与当前具体病例无关；未开展项目允许暂存草稿但阻止正式开立）。放射系统执行者经 outbox 受理、开始并在短事务内原子发布 `ImagingStudy`、`DiagnosticReport`、`Provenance` 与申请完成状态（检查与签发时间取开单虚拟时间）；病例无可用匹配影像结果或连续三次暂时执行失败时统一落为 `generation-failed`，错误信息不泄露底层真值匹配原因。患者对话模型仅获知“做过哪项检查及时间”，绝不注入影像所见、印象或报告卡片；不实现 PACS、DICOMweb、放射技师岗位流或增强扫描。阅片闭环见[胸部影像阅片闭环决策](../decisions/implemented/architecture/2026-10-01-chest-imaging-reading-loop.md)。

当部署方额外启用 L4 可选插件 `medical-spatial` 并配置本地无头 Core 侧车与 Python 3.12 Spatial Worker 时，具备该胸部 CT 平扫（`chest-ct-plain`）访问权限的人类门诊医生、住院医生或病区护士可通过 `POST /api/medical-spatial/v1/studies/:studyId/sessions`（登记于 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，严禁智能体调用）建立只读三维 MPR 阅片会话：服务端先复用 `diagnostics` 完整权限与按文件指纹缓存的原始 `.dcm` SHA-256 核验，在 Zone 2 `.data/medical-spatial/clinical-studies/` 下按已核验内容摘要 `assetOutputHash` 复用严格只读且无患者私有元数据的体数据缓存（首访导入后立即关闭可写实例并清理临时 `staging/` 副本），再签发严格 `readOnly: true`（只读实例免启 Python Worker、默认保活 60 秒且 Core 独立拒绝写请求返回 HTTP `403`）、`assistantEnabled: false`、经同源白名单代理 `/api/medical-spatial/v1/leases/:leaseId/core/*` 访问且不向浏览器暴露 `sessionToken`、`assetId` 与本机路径的租约；前端原生三平面 MPR `<canvas>` 首帧实际绘制后单次触发既有 `onFrameShown` 放行已阅确认，侧车或 Python Worker 不可用时平滑退回既有 2D `frame-stack` 阅片。当部署策略允许科研写入（`plugin-write-business-db: true`）时，临床三维 MPR `2×2` 右下角第 4 格还支持按需生成或展示缓存的 Zone 2 隔离「AI 3D 重建建议」（经 `GET/POST /api/medical-spatial/v1/studies/:studyId/ai-advisory`，列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，生成后仅对外签发严格 `readOnly: true` 租约渲染交互式 3D 表面与三平面半透明轮廓叠加，零写临床病历库），报告阅片栏同时提供「AI / 3D 重建」一键桥接，经 `POST /api/medical-spatial/v1/studies/:studyId/research-handoff`（同样位于 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`）将已授权 CT 幂等桥接至当前工作区/Epoch 的 `/imaging` 科研工作台项目并自动直达打开（不写临床病历库，详见[Medical Spatial 可选侧车插件决策](../decisions/implemented/architecture/2026-12-29-medical-spatial-optional-plugin.md)）。

### 乳腺切片病理会诊闭环

病理申请定位于患者携带外院既往乳腺手术 H&E 切片来院的病理会诊，“已开展”同样由服务启用标志与本地切片素材就绪状态联合决定。目录查询同时返回当前病例可送检的既往手术清单（仅筛选医生本已可见的来源病史中编码相容且早于本次就诊的手术，不读取隐藏病情或素材占用），草稿与正式开立均校验所选手术位于可送检清单内并冻结为申请明细快照，不将外院病史转换为本院 `Procedure`。

病理系统执行者经 outbox 完成收片登记（`accepted`）、阅片（`in-progress`）与报告签发：在同一短事务内创建采集时间为既往手术时间且接收时间为收片虚拟时间的 H&E 染色 `Specimen`、模态为 `SM` 的 `ImagingStudy`、同时引用二者的 `DiagnosticReport`（含标本信息、镜下所见、病理诊断、既有免疫组化结果与备注）及 `Provenance`；无相符切片时置为 `generation-failed`。患者对话模型仅获知“会诊已受理”，不注入镜下所见或病理诊断；不实现本院活检取材、冰冻切片、免疫组化／分子湿实验制片或乳腺以外器官。切片导入与会诊闭环见[病理切片导入与乳腺会诊决策](../decisions/implemented/architecture/2026-10-02-pathology-slide-ingest.md)。

## 医院申请入站与外部报告追踪

P-02、P-03 由 `longitudinal-care` 消费 `service-request-feed`。患者须唯一匹配，责任职工须经 `staff-identity` 映射到唯一有效岗位，并与本院授权的门诊医生岗位一致。匹配失败进入死信。系统按岗位所在组织建立无原就诊的检查结果闭环、主诊责任和 Task，在 ServiceRequest 上保留医院申请单号。相同工作区、Epoch、患者、申请来源与单号的重投复用原申请。

`clinical-evidence` 消费 `diagnostic-report-feed`。在同一工作区、Epoch 和患者下，按 `placerOrderNo` 对所有来源可证的医院申请判唯一，已取消或已关闭的申请仍参与判重。只有唯一申请的闭环仍可接收报告时才关联，申请与报告可来自不同系统。先到的报告可在申请入站时补链，已认领的回执保持原关联，缺号或歧义的回执留在孤儿队列。

部分报告保留待回责任，修订保留旧版链。申请完成不代表复核完成。撤销或录入错误只取消对应的待回责任。全部取消且没有报告时取消闭环和 Task，已有报告时保留报告及复核待办。

### 闭环报告逐版复核

闭环详情的 `reports[].pendingReview` 表示该版本是否仍缺医技已阅或外部报告复核。当前责任医生与接手医生另按本人和执业岗位查看 `reviewTasks`，每项绑定报告编号和版本。只读交班、单元池读取、原就诊权限均不授予闭环复核权。无原就诊的外部报告按闭环患者校验，已有报告可先行核对，待回申请仍留在原闭环。

闭环工作列表和顶栏提醒共用逐版详情。院内报告直接读取医技版本正文，含定性检验结果、放射所见、功能检查指标和病理镜下描述。外部报告按版本读取报告与患者匹配的观测值。启用阅片器时，放射和病理须在本次窗口成功显示才能核对。原病例读取权不足时，医技只对获该份报告复核授权的岗位开放关联检查，不授予整个病例的读取权。

医生核对时，院内报告复用四类医技的当前申请、内容与素材可用性校验，已有已阅事实保持原确认人。每次新增本人依据都重验素材，缺失时返回 `409 IMAGING_STUDY_UNAVAILABLE`。备班医生接手后，闭环本人事项、核对与依据核验归最近接手且仍在该闭环团队中生效的备班岗位。原岗位不能重放核对回执，医技已阅仍按申请和报告复核授权独立裁决。外部报告在关联上保存最近复核岗位与业务时间。两种来源均在关联历史逐人追加核对事件。同一医生同一岗位重复核对同一版本返回原依据。更正替代的版本保留历史，无法继续核对。内部 `CLOSURE_REVIEW_PORT.requireReviewed` 在调用方事务中核验非空且不重复的报告集合、当前患者、岗位、版本和本人核对事件，返回依据及仍待回的申请。复核不触发患者放行、告知或整环结束。

### 照护计划首次签批

门诊病历、诊断或处方与计划草稿可以共存。普通签批栏只选择临床内容，照护计划面板单独预演和签批随访动作组。签批时由 `SubjectPackTransactionPort.adoptInTransaction` 在同一事务核实包版本和主体范围，计划表锁定已采用的包编号与版本。

来源主体的 `followUpDecisions` 可明确给出稳定决定与包、方案及其版本的对应关系。签批逐项核对该关系，不允许改名绕过互斥。未声明替代关系的方案可分别制定目标。门诊、住院及术后组套先联合筛查适用套餐，再按指定的 `templateId` 返回结果。套餐仅在目的键、条目类型和匹配目录编号均相同时合并跨包筛查依据。参数冲突和禁忌优先拦截，完全相同的条目只保留一份可执行候选。

全院、专科轻切面、P-02 和 P-03 的责任医生可以从门诊病例或已有长期责任的患者起草计划。P-01 不启用纵向照护。医生选择来源主体已采用的确切专病包和随访方案，调整目标、时间点、采集内容、宣教、异常分档与升级、退出条件、面对面要求和转介条件。退出和转介可引用方案内采集项，设置最少出现次数和测量值上下限，沿用声明单位。

助手通过 `clinical-changeset.propose` 写入建议层。责任医生经 `clinical-changeset.adopt` 采纳或 `clinical-changeset.edit` 编辑并留下采纳审计后，才可预演。预演在隔离副本中静默试跑签批事务。每份变更只有一个可签批的 `longitudinal-action` 组，可包含多份首次生效动作。同一工作区和 Epoch 内，来源主体的稳定决定在首版中唯一，另开变更也不能重复生效。

预演摘要绑定工作区、Epoch、来源主体、当前账号和岗位、变更版本、组、完整载荷与来源采用版本。签批只接受本人确认的单组预演，重新检查责任和方案资产。`clinical-proposal` 经 `PLAN_ACTION_PORT` 在同一事务内执行 `longitudinal.action.apply`，写入独立主体绑定、计划及首版快照、照护团队、FHIR `CarePlan`、计划主体变更和签批回执。任一项失败全部回滚。同键同参按原回执恢复。签批医生默认担任主诊，也可指定有效主诊、随访护士和科室单元池。计划不自动发信或生成工作项。

计划读取与历史按计划主体授权。退出长期管理须有患者长期责任和每一份相关计划的管理权。预览和提交查询同一工作区与 Epoch 下患者和包的全部计划，集合指纹包含计划编号、状态、版本、包版本及责任范围。缺少端口或任一责任时拒绝操作，集合变化须重新预览。退出保留计划、个体目标与主体绑定。参见[签批事务决策](../decisions/implemented/architecture/2026-12-13-care-plan-signature.md)。

### 随访工作项与交付计时

`longitudinal-care` 持有权威 `STRICT` 表 `care_work_item`，向 `BusinessClock.registerDueScanner` 注册到期扫描器 `longitudinal-care.followup-due`，按生效照护计划的 `effectiveAt + candidateTimepoints[i].offsetDays` 与业务时钟推进分页拉取（按优先级、到期时间与稳定键排序），在 `system:followup` 单项事务中幂等生成工作项并写入确定性结构化随访卡（`generationMode: 'deterministic-structured-card'`，不依赖模型配置或额度）。未终结工作项纳入 `hasOpenWork` 纵向工作探针阻止场景运行完成，相关读写与处置命令仅要求当前活动 Epoch。

自动触达判定通过 `CARE_WORK_ITEM_PORT.assertAutomaticOutreachEligible` 在同事务复核生效计划与版本、患者死亡／通道死亡关闭（返回 `409 CARE_PLAN_PATIENT_DECEASED` 并阻断新工作项生成）、`PatientChannelPort.assertAutomaticOutbound`（未同意返回 `409 CARE_PLAN_CONSENT_REQUIRED`，全渠道退订返回 `409 PATIENT_CHANNEL_OPTED_OUT`）以及业务时间安静时段（`08:00–20:30 Asia/Shanghai`，窗外返回 `409 WORK_ITEM_QUIET_HOURS`）。通知端口默认 `unconnected` 时，到期工作项进入 `pending-contact`（待联系），绝不误记为已外发或失联。

`longitudinal.work-item.list`、`longitudinal.work-item.read` 与 `longitudinal.work-item.outreach.list` 按照护团队访问裁决开放给 `outpatient-doctor`、`followup-nurse` 及受权只读助手（受 `LONGITUDINAL_SCOPE_LOOKUP_PORT` 绑定患者作用域约束，外发记录查询绝不返回明文入口令牌或 Cookie）。`longitudinal.work-item.claim`、`longitudinal.work-item.record-contact`、`longitudinal.work-item.escalate` 与 `longitudinal.work-item.resolve` 仅限有权人类本人执行：随访护士认领同步写入 `followup-claim` 照护团队记录；`record-contact` 同事务落盘权威表 `care_outreach_attempt` 并区分未接通、已通知未交付、入口已交付及电话核实摘要，未接通或未交付保持 `pending-contact` 且 `reply_deadline_at` 为空，仅在已存在有效随访入口（经 `identity.patient-channel.entry.issue` 签发且未过期/锁定/吊销）且首次实际交付登记时按交付业务时间加方案窗口写入 `delivered_at` 与 `reply_deadline_at`，同键重放与后续联系绝不续期；`escalate` 复核升级目标医生已具备该随访主体的写权（复用 `AccessJudgmentService.evaluateSubjectAccess`），目标无写权时返回 `403 WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED` 且不静默扩大照护团队；面对面工作项（`in-person-followup`）由表级约束与命令层双重禁止自动完成并返回 `422 WORK_ITEM_IN_PERSON_REQUIRED`，常规工作项自动完成前亦须核验随访卡全部必答条目及关联派生输入均已有可用答案，未补齐或含“记不清／未查”（`unknown`）等不可用答案时返回 `409 WORK_ITEM_INCOMPLETE_REPLY`。能力矩阵在 `patient-channel` 未接入外部通知端口时如实标明 `outreachMode: 'manual-contact'` 与人工触达。

患者通道 `followup` 作用域绑定单个随访工作项（7 天一次性入口 `/p/followup#<token>`，换领立即作废旧入口，患者死亡或计划已终结拒绝签发）。患者在中文 H5 `/p/followup` 擦除地址栏令牌并强制核对出生日期后获得仅限 `/api/patient-channel` 的独立 Cookie 与 `X-Patient-Page`；所有随访读写经 `PatientChannelPort.withFollowup` 锁定单人单工作项与 `system:patient-channel` 白名单。首次进入 `GET /api/patient-channel/followup` 仅展示院后随访登记说明（如实标明按规则收集并由医护团队人工复核）与同意按钮，未同意前不展开自动问答且 `POST /api/patient-channel/followup/reply` 返回 `409 CARE_PLAN_CONSENT_REQUIRED`；点击同意经 `POST /api/patient-channel/followup/consent` 落盘 `patient_channel_consent` 与 FHIR `Consent` 后展示当前计划个体目标与单张固定随访卡。提交 `POST /api/patient-channel/followup/reply` 在同一事务中写入 `care_outreach_attempt` 原始问答并调用 `CARE_WORK_ITEM_PORT.recordPatientReplyInTransaction` 按条目累积合并多轮患者回复、经 `CLINICAL_REPORTED_FACTS_PORT` 登记 `clinmesh-followup-reply` 待采信事实（`institutionScope: 'local'`，`provisional` + `reported-unverified`，采信前不参与临床评分与红线），并按计划 `abnormalityRules` 与派生输入执行确定性分档：命中 `urgent-red-flag` 独立于安静时段立即返回线下急诊指引并置为 `urgent-red-flag` / `pending-escalation` 升级给护士与责任医生，非红旗归 `same-day-manual` 或 `routine`；部分常规回复或必答条目仍为“记不清／未查”时保持 `awaiting-patient` 等待补答，补齐全部必答可用答案后才允许进入自动完成。患者可随时调用 `POST /api/patient-channel/followup/handoff` 转人工，或在右上角两级退订菜单经本人确认执行：① `POST /api/patient-channel/followup/withdraw-plan` 同事务将本 `care_plan` 置为 `revoked` 并记退出原因、同步 FHIR `CarePlan`、关闭计划待签批变更与照护团队责任、取消该计划未完成工作项与待投递外发，不影响其他计划与全渠道同意；② `POST /api/patient-channel/consent/opt-out` 关闭本院全部自动随访通知并保留计划。医生在 `/consultation` 打开 `CarePlanPanel` 可查看该患者随访工作项的只读摘要列表（时点、状态、分档与到期时间）。参见[随访工作项与交付计时决策](../decisions/implemented/architecture/2026-12-13-followup-work-items.md)与[随访通道人工交付与患者端 H5 决策](../decisions/implemented/architecture/2026-12-13-followup-channel-and-outreach.md)。

### 闭环逐版放行与更正追回

闭环的 `revision` 覆盖回报、核对、签批和患者确认。待签批变更另有 `rev`，同一时刻只有一个可编辑的 `longitudinal-action` 组。编辑替换整组并使预演失效。预演绑定医生、岗位、版本与完整动作，签批在当前 Epoch 的命令事务内重新裁决责任与版本，按序执行整组。部分放行冻结本人逐版核对证据、当时待回申请、说明与下一步。后续放行追加独立记录。

工作列表与顶栏按闭环编号区分同一患者、同一报告的不同责任。医生按报告版本填写说明，按放行编号分别填写告知、处置与追回记录。保存只清理对应输入。更正后由医生显式移除失效动作，保存剩余动作或补入新版说明，再预演整组。编辑、预演与签批按账号、完整 Actor、患者及闭环隔离原请求。结果未知时先恢复原回执，查无回执时按原版本、载荷和幂等键重发。

已验证的 `result` 会话通过 `closure/<闭环编号>` 绑定患者。入口签发、读取与确认均要求当前 Epoch 有效，允许场景运行已完成。`GET /api/patient-channel/results` 要求 [患者通道认证](security-and-reliability.md#患者通道认证) 的页面标识与会话一致。响应包含各申请当前进度及有效说明、放行医生、报告版本、下一步和签批时待回快照。已认领且没有申请的报告按报告取最新版本显示一条进度，未放行时不返回数值或解读。逐次放行首次返回时记录触达事件，重复读取不重复记账。`POST /api/patient-channel/results/confirm` 接受单个 `releaseId` 与按卡片顺序列出的 `expectedReports`（报告编号及版本）。同一事务内核对有效放行的完整版本列表，已撤回、跨闭环或版本不符返回 409。患者只可确认仍待告知的放行，成功回执包含该次放行编号与 `confirmed: true`。同一放行重复提交复用回执，已撤回内容拒绝重放。消息送达与已读都不能代替告知。仍有待回申请、未放行报告、任一有效放行的待告知或未结处置、待追回时不能结束。追加版本保留旧版有效放行的责任。最后一项待回申请取消时同样检查结束条件。无需后续且条件齐备时按放行医生自动结束。需后续时由医生记录处置或承接，再签批结束。

门诊医生在闭环签批详情签发患者结果入口，并按报告编号、版本和说明核对患者确认。结束后可从「已结束闭环告知记录」查看并重新签发，包含无需告知的有效放行。更正后原放行退出有效说明，已确认的旧版本保留历史并产生追回责任。

闭环结束后，有该闭环读取权限的门诊医生本人仍可为有效放行签发或重签患者入口，签批写锁保持生效。申请全部取消且报告均已失效时，历史报告保留作追溯依据。若仍有追回责任，保留待签批变更至最后一条追回处理完成，再同步取消闭环和 FHIR `Task` 并关闭变更。

院内更正以医技更正钩子的旧报告历史引用为准。外部修订以回执对应的报告版本为准。撤回保留原始放行历史，已触达的说明形成逐次追回责任。已结束的闭环恢复主诊与待签批变更，FHIR `Task` 回到 `in-progress`，历史保留逐次签批、告知与撤回依据。详见[闭环动作组决策](../decisions/implemented/architecture/2026-12-13-closure-action-batch.md)。

## 连续报告阅读、集中已阅与不可变报告修订

### 门诊与住院连续阅读及集中已阅

门诊检验、功能检查、放射与病理共用一个阅读窗口。检验检查首屏优先列出待查看报告，检验按危急值、异常、未见异常排序。点「阅读」选中报告，成功呈现全文后，以当前责任医生身份向 `POST /api/his/v1/encounters/{encounterId}/reports/actions/view` 提交报告编号和资源版本。侧栏、申请列表、阅读窗口与完诊清单均按同一版本的复核事实和当前医生的查看事实显示「待查看」「已查看待复核」「已复核」。签发新版后须重新查看。查询、代理读取、查看回执重放均不能复核报告。

`Report Acknowledgement` 绑定具体的 `DiagnosticReport` 版本。对当前已签报告，医生在临床签批预演中确认复核清单或[签署完诊](outpatient-workflows.md#主接诊责任与七项完诊门禁)，同事务复核。复核递增申请版本并产生 `ReportAcknowledgement/<id>`，保留报告原文和 FHIR 资源版本。每版仅一条复核事实。完诊后回报走检查结果闭环授权，复用医技复核规则。放射或病理摘要可由医生插入病历草稿，未签修订须提交或放弃。

住院阅读与逐项确认按住院责任科室和病区授权，转科后由新科室接管。住院报告发布不触发门诊对话卡片。确认和重放均核对当前权限与报告版本。交班失权或无授权返回 `403 ROLE_NOT_ALLOWED`，已被取代的旧版返回 `409 WORKFLOW_CONFLICT`。

### 受控不可变报告修订

检验（`laboratory-report.correct`）、放射（`imaging-report.correct`）、病理（`pathology-report.correct`）与功能检查（`examination-report.correct`）四类报告更正仅允许当前激活岗位为 `administrator` 的受信入口发起（功能检查更正仅限人类管理员，CLI 须显式传 `--yes` 并按报告编号做任务关联放行），服务端不再将其改写为 `lis-system` / `ris-system` / `pathology-system` 等系统角色，而是直接以管理员本人及 `administrator` 角色执行并在回执、`AuditEvent` 与 `Provenance` 中完整保留操作者当前的 `Practitioner`、`Practitioner Role`、`Location` 与 `administrator` 角色（管理员可按本人身份查询该命令回执），同时保持更正后报告资源结构（分类、编码与执行科室快照）不变（普通临床账户与请求体严禁伪造系统角色；已归档住院病例受归档写锁保护而拒绝更正）。

更正请求校验申请当前处于 `reported` 或 `acknowledged`、目标报告为当前最新已签报告（支持对 `final`、`amended`、`corrected` 连续更正，拒绝已被取代的旧报告并返回 `409 WORKFLOW_CONFLICT`）、申请 expected version 与原 `DiagnosticReport` expected version：检验更正要求提供更正原因、结论以及覆盖原报告全部结果编码且无重复的完整数值集合；功能检查更正提交完整更正后的结论、结构化结果集与更正原因；放射与病理更正仅允许从同一影像／切片素材下另一份已预先核对发布的报告修订版本中选择，严禁自由改写文本或替换像素素材。每次更正均为新的 `DiagnosticReport` 分配全新 logical ID 且写入 `status=corrected`（检验与功能检查同步产出新的 `Observation`，仅值相对前版确有变化的项目写入 `Observation.status=corrected`，值未变化及功能检查中旧报告未出现的新增结果编码按 FHIR R5 写入 `Observation.status=final`；临床事实总账照此并结合所属 `corrected` 报告派生事实状态，继续参与评分与临床质控红线），保留原报告与原 `Report Acknowledgement` 历史只读可查，创建以标准 `Provenance.entity.role=revision` 引用被替代报告（及前版观察）的新 `Provenance`（不在 R5 `DiagnosticReport` 上伪造非标准 `relatesTo` 字段），并在领域修订表通过 latest-only 唯一约束维护线性替代链。在 `Provenance` 与修订链写入、申请指向新报告并回退至 `reported`（清空当前已阅投影）之后、同一事务提交之前，四类更正统一发布同事务钩子 `DIAGNOSTICS_REPORT_CORRECTED_HOOK`（载荷含 `kind`、`requestId`、`caseId`、`context`、`previousReportReference`、`reportReference`、`status`），供订阅方在同一事务内直接读到更新后的申请指针与修订链。更正提交后，临床有权岗位须对新报告版本重新阅读并确认已阅；职工端各报告视图（含门诊完诊病例页）沿用既有修订链展示历史版本与更正原因，不新增状态标签。相关取舍见[报告更正语义、同事务更正钩子与已阅复核授权决策](../decisions/implemented/architecture/2026-12-10-diagnostics-report-correction-and-review-authorization.md)。
