# Agent Note: ClinMesh Preview 多科室选科、专病伴随助手与管理准入展示

Status: implemented

## Problem

ClinMesh 默认单病区单账号种子（`cn-renhe-general`）与空候诊队列面向研发和回归测试，客户演示时存在四个断层：

1. 缺乏中国三甲医院 HIS 常见的“登录后选择本次执业科室”入口与门诊科室级队列隔离；
2. 新库启动后需手动逐个准备病例、挂号、分诊、签病历并推动检查报告，无法开箱即用演示高危胸痛、肾功能用药红线、遗传血脂早筛与临界病变 FFR 决策四条典型专病闭环；
3. 右侧临床助手未直观呈现当前患者已启用的专病上下文、关键客观评分/提示与指南逐字原文抽屉，同时客户演示期应尽量不侵入主内容区已稳定的临床工作台排版；
4. 医院医务科与信息科管理层缺少面向非研发视角的专病包安全底线预检、上线准入考场、锁定指南可逆撤回演练与脱敏操作留痕展示页。

## Decision

在保持默认 `cn-renhe-general` 基线、FHIR R5 契约与 `hisOperationCatalog` 临床工具目录零破坏的前提下，以显式环境变量 `CLINMESH_PREVIEW_MODE=true` 门控交付四项可独立验证的能力：

1. **多科室配置包与登录后选科隔离（`data/hospital-packs/cn-renhe-preview/`）**：
   - 新增独立配置包 `cn-renhe-preview`（复用 `ward-general` 作为“心内一病区”以维持住院单病区不变式，扩展心血管内科与内分泌科门诊及肾功能安全替代药 `medication-insulin-glargine`）。
   - 仅在 Preview 模式初始化多执业身份自然人账号 `linhai@demo.clinmesh.local`（复用 `User -> Membership -> PractitionerRole` 模型），并在 `/api/auth/context` 扩展向后兼容可选字段（`previewMode`、`hospitalName`、`roleSelectedExplicitly`、`organizationName`、`activeCaseCount`）。
   - 门诊候诊列表、单病例读取与按就诊写操作（`requireDoctorCase` 与 `caseByEncounter`）按执业 `PractitionerRole.organizationId`（`department-*`）实施 SQL 下推过滤与跨科 `403 ROLE_NOT_ALLOWED` 拒绝，保留院级默认账号 `organization-clinmesh` 的全院向后兼容。
   - 前端提供登录后 `DepartmentPortal` 选科页（展示科室名称、执业角色与实时候诊/在院人数）、顶栏科室切换胶囊与左侧应用轨「换科室」入口，并在 Preview 模式下隐藏内部演示措辞。
2. **开箱即用 4 剧本编排与顶栏「重置演示」（`apps/server/src/modules/case-simulation/application/preview-demo-service.ts`、`http/preview-routes.ts`）**：
   - Preview 首次启动且当前 Epoch 无临床就诊记录时，经真实命令编排（零直写业务表、零外部模型调用）自动灌入 4 个作者编写病例：陈志远（心内门诊急性胸痛干净起步，仅含患者首条开场白与空白病历，供现场语音问诊触发无感伴随写病历与急查闭环）、王淑芬（内分泌门诊已签病历与肌酐回报 `eGFR < 30`，就绪演练二甲双胍 L1 硬红线与甘精胰岛素安全替代）、周明远（心内门诊跨年度外院 LDL-C 与 FH 早筛，内置甲功五项正常真值支持 TSH 排他开单）、周秀兰（心内一病区 `standby-pci` + `FFR = 0.86` 造影报告 + 心动过缓体征与在用他汀）；且 Preview 模式下门诊检查／检验自动跳过预收费门禁，开立后直接入队回报结果（与 W2-5 `waived` 语义对齐，零数据库迁移），并允许作者病例未预置的常规 `laboratory-cn` 检验子项回退到确定性成人健康基线（`adult-reference-baseline`），同时保持默认模式与 DSAP 考卷的严格真值门禁不变；门诊医生开具住院证（`inpatient.referral.issue`）时，Preview 绿色通道经真实 `inpatient.admission.register`（`depositFen: 0`、关联原门诊与合成病例来源）与 `inpatient.admission.receive`（自动分配目标病区首个空闲床位，并将 `cn-renhe-preview` `room-general-101` 扩为 4 床）直接完成入科，使主任医师切至「心内一病区」即可连续接诊查房（默认非 Preview 模式保持登记员与病区护士分角色交接不变）。
   - 路由经 `createCaseSimulationModule` 通过 `ModuleHost` 注册，提供 `/api/sim/v1/preview/reset` 与顶栏带二次确认（含 `data-agent-confirm`）的「重置演示」按钮，按 `clearPatientLibrary: true` 开启新 Epoch、清空内存态 Preview 治理覆盖并重建 4 剧本。
3. **零主内容区侵入的右侧专病感知伴随模式（`apps/web/src/features/assistant/`）**：
   - 仅在 `ActiveEncounterContext` 补充非视觉元数据（`targetKind`、`queryScope`），主内容区 `outpatient` / `inpatient` 布局与中部 `DiseasePackPopover` 保持不变。
   - 在 `clinician-assistant-sidebar.tsx` 48px 顶栏下方挂载可折叠且持久化折叠状态的 `AssistantSpecialtyDock`，与中部 `DiseasePackPopover` 共享完全一致的 `diseasePackKeys` TanStack Query 缓存实现双向同步，提供只读逐字指南原文抽屉（`Sheet`）与纯数据驱动的动态专病快捷指令（零硬编码专病包/专题 ID）。
4. **《专病管理与上线准入》三标签页与可逆演练覆盖层（`apps/server/src/modules/case-simulation/application/preview-governance-service.ts`、`apps/web/src/features/data-governance/disease-governance-page.tsx`）**：
   - 在 `/api/sim/v1/admin/governance/*` 提供 5 个专病治理接口（经 `ModuleHost` 挂载于 `case-simulation` 模块，不污染临床 `/api/his/v1/*` 操作目录）：三层合并 `mergeThreeLayerPack` 纯内存安全底线预检、上线准入考场（支持经真实 `DiseasePackExamService` 的 `injectFault: 'guideline-invalid'` 触发知识层阻断）、锁定指南列表、Preview 内存态可逆模拟撤回覆盖层（`PreviewGuidelineCorpusOverlay` 代理 `readReferences`，绝不修改不可变 `.data/clinmesh-guidelines.sqlite`）以及含时间戳的 `AuditQuery` 脱敏操作留痕。
   - 鉴权按自然人治理授权校验：拥有 `administrator` 治理授权的主任医师（如林海）可在当前临床科室会话中直接调用上述 5 个接口，由路由层桥接其获授的管理员 `PractitionerRole` 构造合规 `ActorContext`（同时保留原 `actorId` 归属留痕），前端不切换会话角色、也不在主任医师角色菜单暴露独立管理员身份；无治理授权的普通临床账号与非管理员 Agent Token 仍被 `403 ROLE_NOT_ALLOWED` 拒绝。
   - 路由注册为 `/governance/disease-packs`，由选科门户底栏与左侧应用轨「专病管理」直达，且不覆写临床空间上次访问记忆；若尚未选科即从选科门户进入专病管理，点击「工作台」时弹出选科页而非误入旧管理员患者库（`/scenario-data`）。

## Alternatives considered

- **直接改造默认 `cn-renhe-general` 并全局开启多科室种子**：会破坏既有单科回归测试、文档基线与 `auth-scenario-http.test.ts` 的严格会话断言，故改为 `CLINMESH_PREVIEW_MODE=true` 显式门控。
- **在临床主内容区重写患者头部与右侧双栏**：违反保持主内容区 UI 稳定的约束且会引入测试大规模回归，故收敛为复用右侧 `clinician-assistant-sidebar.tsx` 并通过 `diseasePackKeys` 与中部 `DiseasePackPopover` 共享缓存。
- **直接修改 `.data/clinmesh-guidelines.sqlite` 实现指南撤回演练**：破坏只读参考/指南库不可变性且重置困难，故改为内存态 `Proxy` 覆盖层，确保只读库零写入且一键可逆恢复。
- **将 Preview 重置与治理预检路由放入 `/api/his/v1/*`**：会把非临床演练接口混入 Agent Capability Grant 与 `hisOperationCatalog` 临床工具目录，故统一归口 `/api/sim/v1/*`。

## Consequences

- **默认模式零影响**：未设置 `CLINMESH_PREVIEW_MODE=true` 时，医院包、账号种子、会话响应、队列行为、只读指南库及全部临床路由与先前完全一致；`/api/sim/v1/preview/*` 与模拟撤回接口返回 `403 PREVIEW_MODE_DISABLED`。
- **强权限边界与零切角临床治理**：无专病治理授权的普通临床账号及非管理员 Agent Token 访问 `/api/sim/v1/admin/governance/*` 仍返回 `403 ROLE_NOT_ALLOWED`；具备治理授权的主任医师可在临床执业会话中直接切换「工作台 ↔ 专病管理」且保持当前临床科室与状态不丢失，旧研发管理员账号（`admin@demo.clinmesh.local`）在非 Preview 模式下仍正常访问 `/scenario-data`。
- **维护约束**：所有专病感知、动态快捷指令与管理页均由运行时目录与契约驱动，继续受 `verify-no-hardcoded-pack-ids`、`verify:boundaries`、`lint:ui-consistency` 与 `his-operation-catalog.test.ts` 自动门禁约束。
