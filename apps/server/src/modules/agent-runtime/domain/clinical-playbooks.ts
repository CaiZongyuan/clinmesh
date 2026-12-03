import type { ClinicalPlaybookSummary } from '@clinmesh/contracts/applications'

/**
 * Single source of truth for ClinMesh Clinical & Application Platform Playbooks.
 * Consumed by both `read_clinical_playbook` (agent tool) and `/api/apps/v1/playbooks`
 * (App Studio / App Host guidance drawer). Zero hardcoded Disease Pack IDs.
 */
export const CLINICAL_PLAYBOOK_CATALOG: readonly ClinicalPlaybookSummary[] = [
  {
    id: 'outpatient-briefing',
    title: '门诊病例综合简报 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '接诊前单次聚合可见病史、检验检查、指南主张与前端草稿感知。',
    content: [
      '# 门诊病例综合简报 Playbook',
      '1. 首选调用 `macro_clinical_briefing({ caseId, encounterId })` 一次性并行获取可见病例、分诊生命体征、既往史、全部已发布检验报告、临床评分与完诊预览。',
      '2. 明确区分异常指标（H/L）与正常指标，并标出参考范围与待确认已阅状态。',
      '3. 红线：严格遵守 Reveal Policy，严禁臆造或推测未向医生公开的隐藏诊断。',
    ].join('\n'),
  },
  {
    id: 'outpatient-safety-audit',
    title: '门诊完诊前安全与临床质控预检 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '核查首版病历签署前提、七项完诊阻断项与高危确认前检查。',
    content: [
      '# 门诊完诊前安全与临床质控预检 Playbook',
      '1. 调用 `macro_safety_completion_audit({ caseId, encounterId })` 一次核查完诊阻断项、临床质控、专病评分、指南主题与医嘱组草稿。',
      '2. 纯审计任务禁止执行写操作，逐条列出待补齐项与优先级。',
    ].join('\n'),
  },
  {
    id: 'outpatient-e2e-write',
    title: '门诊自动化问诊、起草与一次确认闭环 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '先读后改、先预检后批签，保护医生手改内容并严格经确认卡片提交。',
    content: [
      '# 门诊自动化问诊、起草与一次确认闭环 Playbook',
      '核心原则：**自主完成全部准备工作，所有正式临床提交合并为 1 张确认卡片由医生一次确认**，严禁逐项反复弹窗打扰医生。',
      '1. **主动向患者问诊**：直接调用 `macro_consultation_ask({ message })`（内置自动获取最新 `consultation.version`，一步拿到患者回复，严禁手猜或循环试探版本号）。',
      '2. **查目录与版本号**：调用 `macro_outpatient_write_preflight({})` 获取最新病例版本与常用目录；查检验/检查/影像/诊断/药品目录优先用 `macro_search_clinical_catalog({ kind, queries })`（支持任意长度中文关键词）。',
      '3. **自主保存草稿**：`encounter_clinical_document_draft_set`、`encounter_diagnosis_draft_set`、`encounter_prescription_draft_set` 均可直接自主落库（也可配合 `ui_navigate_workspace` 切到对应栏位供医生直观查看）。',
      '4. **多项正式提交一次确认（强烈推荐）**：如需同时签署病历、确认诊断、开立多项检验/心电图/影像或签发处方，**直接调用 1 次 `batch_confirm_clinical_orders`** 把所有待签发/待确认项打包成 1 张清晰清单让医生一键确认；仅单项确认时才调用单独的 `*_sign` / `*_confirm` / `*_issue`。',
      '5. **完诊**：确认前置门禁满足后，可在 `batch_confirm_clinical_orders` 中一并勾选 `completeEncounter: true` 或单独调用 `encounter_complete`。',
    ].join('\n'),
  },
  {
    id: 'inpatient-workflow',
    title: '住院工作流自动化 Playbook',
    category: 'clinical-workflow',
    specialty: 'inpatient',
    summary: '按需检索住院领域操作并遵循高危写入人工确认边界。',
    content: [
      '# 住院工作流自动化 Playbook',
      '1. 使用 `tool_search` 或 `codemode`（`searchTools("inpatient ...")`）按需检索住院查询、草稿与医嘱工具。',
      '2. 只读查询、草稿保存与费用推演/准备工具可自主执行；住院诊断确认、医嘱开立/校对/停嘱、发药给药执行、手术与高值耗材记录、住院检查开立/送检/取消、转科分床、出院清床、病案提交/审核/归档、医保核定及退费冲红均受统一 `Clinical Risk Tier` 确认红线保护，禁止在 `codemode` 中嵌套调用，必须由模型顶层调用以弹出【医生确认卡片】待人工确认后生效。',
    ].join('\n'),
  },
  {
    id: 'frontend-ui-collab',
    title: '前端工作台导航与未保存表单协同 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '使用 @ui-sdk/react 桥接感知页面草稿、局部填表与一键撤销。',
    content: [
      '# 前端工作台导航与未保存表单协同 Playbook（默认放行制）',
      '1. **切换工作区栏位/页签**：直接调用 `ui_navigate_workspace({ target: "病历记录" })`（支持“问诊记录/患者对话”、“病历记录/病历栏”、“诊断”、“检验检查”、“处方”等模糊或精确名称），系统自动驱动虚拟光标与页签高亮完成切换，默认放行无拦截。',
      '2. **读取当前画面控件**：调用 `ui_read_workspace({})` 获取当前工作区全部可见控件（含 `ref`、`label`、`actions`、`items`、`value`）与 `humanEditedLabels`（医生手改未保存字段清单）。',
      '3. **批量预填表单草稿**：调用 `ui_stage_form_draft({ changes })` 实时写入屏幕表单；内置手改锁会自动跳过医生刚手改的字段绝不覆写，并支持医生一键撤销。',
      '4. **通用界面交互**：调用 `ui_act_workspace({ steps })` 可执行任意非黑名单控件的合法动作（`setValue`、`press`、`setOpen`、`open`、`close`、`toggle`、`setChecked` 等）；仅命中带 `data-agent-confirm` 的高危提交按钮时会被门禁拦截，此时请改用对应的后端审批工具以弹出医生一键确认卡片。',
    ].join('\n'),
  },
  {
    id: 'app-builder-manifest-authoring',
    title: '自定义临床应用（Host-Native App Manifest）构建指南',
    category: 'app-builder',
    specialty: 'platform',
    summary: '指导 Agent 使用声明式 App Manifest + AnalyticalQuery + OpenUI 动态块组装多页受信原生 React 应用。',
    content: [
      'Playbook: app-builder-manifest-authoring',
      '1. 先调用 app_list 了解当前工作区已有应用与内置专病模板；若已有相近模板，优先基于其页面结构与查询模型迭代，避免凭空臆造字段名。',
      '2. 设计多页结构（pages[]）：推荐按「总览 KPI + 趋势图表（kpi-grid / chart）」->「交互明细与透视分析（data-table / pivot）」->「OpenUI 情景推演（openui）」->「合规动作与 Playbook（action-bar / markdown）」分层组织。',
      '3. 数据绑定必须使用声明式 AnalyticalQuery（严禁手写任意 SQL 字符串）：',
      '   - 实时本院运行视图（自动锁死当前 Workspace + Epoch，零 Case Truth）：his_encounters, his_observations, his_diagnoses, his_medications',
      '   - 开源专病湖仓队列（DuckDB Parquet，临床岗位只读）：specialty_diabetes_cohort, specialty_cardiovascular_cohort, specialty_ckd_cohort',
      '   - 计算达标率/控制率/阳性率时，务必使用 agg: "ratio"（如 SUM(controlled)/NULLIF(SUM(total),0)），绝不对预聚合百分比再求 avg。',
      '4. 合规动作（action-bar）仅允许：navigate-workspace（站内深链）、open-assistant（把分析结论转交临床助手走审批流）、read-playbook（查阅操作规范）或白名单 his-operation；严禁绕过 Clinical Risk Tier 直接写回正式医嘱，严禁修改任何 Disease Pack 临床规则。',
      '5. 每次通过 app_upsert_draft 保存草稿后，务必调用 app_validate_draft 检查 schema、权限交集、查询语义、OpenUI AST 预算与上游依赖影响面，全部 error 归零后再提示用户发布。',
      '6. 快速 Schema 口径（严格校验）：',
      '   - AnalyticalQuery: { id, title, model, dimensions: string[], measures: [{ id, label, agg: "count"|"count_distinct"|"sum"|"avg"|"min"|"max"|"ratio", field?, numeratorEquals?, numeratorThresholdOp?, numeratorThresholdValue?, unit?, precision? }], filters: [{ field, op: "eq"|"neq"|"gt"|"gte"|"lt"|"lte"|"in"|"contains"|"is_null"|"not_null", value? }], orderBy: [{ field, direction: "asc"|"desc" }], limit }',
      '   - Manifest: { schemaVersion: "clinmesh.app.v1", slug, title, description, specialty, runtimeMode: "host-native"|"sandbox-tsx", queries: [...], pages: [{ id, title, icon, blocks: [{ id, type: "kpi-grid", queryId, items: [{ label, field, unit?, format? }] } | { id, type: "chart", title, queryId, kind: "line"|"bar", xField, series: [{ field, label }] } | ...] }] }',
    ].join('\n'),
  },
  {
    id: 'app-builder-sandbox-tsx',
    title: 'AI 自定义 React 19 TSX 沙箱应用编译与自愈指南',
    category: 'app-builder',
    specialty: 'platform',
    summary: '使用 esbuild 单包与 MCP Apps (SEP-1865) App Bridge 构建隔离可交互 React 19 TSX 应用，并支持源码毕业。',
    content: [
      'Playbook: app-builder-sandbox-tsx',
      '1. 当声明式 host-native 区块不足以满足定制交互（如动态风险计算器、定制图谱、多步交互式筛选面板）时，将 runtimeMode 设为 "sandbox-tsx"，在 pages 中加入 { type: "sandbox-tsx", entryFile: "src/App.tsx" }，并编写 sourceFiles["src/App.tsx"]。',
      '2. 允许且仅允许从 "react" 与 "@clinmesh/app-sdk" 导入：',
      '   - React Hooks: useState, useEffect, useMemo, useCallback',
      '   - SDK Hooks & UI: useAppContext(), useAppQuery(queryDef), useAppAction(), AppCard, AppStat, AppBadge, AppButton, AppSelect, AppSlider, AppTable, AppBarChart',
      '3. 零信任沙箱红线（违反将被静态安全扫描与 CSP 阻断）：',
      '   - 严禁调用 fetch / XMLHttpRequest / WebSocket / EventSource / navigator.sendBeacon',
      '   - 严禁使用 eval / new Function / dangerouslySetInnerHTML / document.cookie / window.top / window.parent.location',
      '   - 严禁硬编码外部 http:// 或 https:// 资源链接、CDN 或外链图片',
      '   - 所有数据必须经 useAppQuery() 通过 SEP-1865 JSON-RPC App Bridge 向宿主代理请求；所有临床操作必须经 useAppAction().openAssistant(prompt) 交还 Clinician Assistant 走人工确认流程。',
      '4. 保存源码后务必调用 app_compile_tsx 验证 esbuild 单包编译与安全扫描；若出现 TypeScript/JSX 或安全报错，阅读诊断行号立即修复并重编译，直至 ok: true。',
      '5. 验证成熟的沙箱应用可一键导出标准 React 19 TSX + manifest.json + queries/ 项目包，经人工 Code Review 毕业为受信原生宿主模块。',
      '6. sandbox-tsx Manifest 最小结构：{ schemaVersion: "clinmesh.app.v1", slug, title, description, specialty, runtimeMode: "sandbox-tsx", queries: [], pages: [{ id: "main", title: "交互视图", icon: "code", blocks: [{ id: "tsx-main", type: "sandbox-tsx", title: "自定义视图", entryFile: "src/App.tsx", minHeightPx: 540 }] }] }，并附带 sourceFiles: { "src/App.tsx": "..." }。',
    ].join('\n'),
  },
  {
    id: 'specialty-diabetes-metabolic-cohort',
    title: '糖尿病与代谢专病队列分析与随访 Playbook',
    category: 'specialty-analytics',
    specialty: 'endocrinology',
    summary: '针对 specialty_diabetes_cohort 的 HbA1c/空腹血糖/BMI/血压控制率分层、缺失值审计与随访管理规范。',
    content: [
      'Playbook: specialty-diabetes-metabolic-cohort',
      '1. 数据源：specialty_diabetes_cohort（基于 NIDDK/UCI 开源糖尿病临床数据集 + 去标识代谢指标扩展，grain = patient_visit）。',
      '2. 关键维度（dimensions）：age_band, bmi_band, regimen_group, bp_stage, risk_tier, visit_quarter。',
      '3. 核心指标（measures）：',
      '   - 样本量：count（患者/访视例数）',
      '   - 糖化血红蛋白均值：avg(hba1c_pct)（单位 %，常规成人控制目标 < 7.0%）',
      '   - HbA1c 达标率：agg: "ratio", field: "hba1c_pct", numeratorThresholdOp: "lt", numeratorThresholdValue: 7.0（禁止对分组百分比再求平均）',
      '   - 空腹血糖均值：avg(glucose_mmol)（mmol/L），BMI 均值：avg(bmi)，估算肾小球滤过率均值：avg(egfr_ml_min)',
      '4. 临床分析规范：',
      '   - 始终通过 Query Profile 检查 missingCounts，缺失检验项界面必须显示“暂无记录”，严禁补零或隐式插值。',
      '   - 合并 eGFR < 60 mL/min/1.73m² 或血压 >= 140/90 mmHg 的亚组应单列高危风险警示。',
      '   - 任何药物剂量调整或随访方案推演均须标注“辅助分析，非正式医嘱”，并通过 open-assistant 转交临床工作台审批。',
    ].join('\n'),
  },
  {
    id: 'specialty-cardiovascular-risk-cohort',
    title: '心血管与高血压专病队列分析 Playbook',
    category: 'specialty-analytics',
    specialty: 'cardiology',
    summary: '针对 specialty_cardiovascular_cohort（UCI Cleveland Heart Disease）的胸痛表型、静息血压、胆固醇与高危分层规范。',
    content: [
      'Playbook: specialty-cardiovascular-risk-cohort',
      '1. 数据源：specialty_cardiovascular_cohort（源自 UCI Machine Learning Repository Cleveland Heart Disease 303 例开源 CC-BY-4.0 去标识队列，grain = patient_assessment）。',
      '2. 关键维度（dimensions）：age_band, sex, chest_pain_type, bp_stage, risk_tier。',
      '3. 核心指标（measures）：',
      '   - 队列例数：count',
      '   - 静息收缩压均值：avg(resting_bp_mmhg)（mmHg，参考控制线 140 mmHg）',
      '   - 总胆固醇均值：avg(cholesterol_mgdl)（mg/dL）与估算 LDL-C 均值：avg(ldl_mmol)（mmol/L）',
      '   - 冠心病/缺血阳性率：agg: "ratio", field: "coronary_disease_flag", numeratorEquals: 1',
      '   - 血压控制达标率（< 140 mmHg）：agg: "ratio", field: "resting_bp_mmhg", numeratorThresholdOp: "lt", numeratorThresholdValue: 140',
      '4. 临床分析规范：',
      '   - 展示 UCI CC-BY-4.0 数据出处（Lineage）与样本量 N，严禁将开源教学队列结果直接外推为本院真实发病率。',
      '   - 对比本院实时就诊数据时，使用独立 AnalyticalQuery 绑定 his_encounters / his_observations，保持与开源队列显式分区对照。',
    ].join('\n'),
  },
  {
    id: 'specialty-ckd-renal-progression',
    title: '慢性肾脏病（CKD）KDIGO 分期与进展随访 Playbook',
    category: 'specialty-analytics',
    specialty: 'nephrology',
    summary: '针对 specialty_ckd_cohort 的 KDIGO G1–G5 / A1–A3 风险热区、eGFR/UACR 监测与高钾/贫血警戒规范。',
    content: [
      'Playbook: specialty-ckd-renal-progression',
      '1. 数据源：specialty_ckd_cohort（对齐 UCI CKD 开源架构与 KDIGO 2024 分期体系，grain = patient_followup）。',
      '2. 关键维度（dimensions）：kdigo_g_stage, albuminuria_stage, risk_tier, comorbidity_group, age_band。',
      '3. 核心指标（measures）：',
      '   - 队列例数：count',
      '   - eGFR 均值：avg(egfr_ml_min)（mL/min/1.73m²，关注 < 60 与 < 30 阈值）',
      '   - UACR 均值：avg(uacr_mg_g)（mg/g）与血清钾均值：avg(potassium_mmol)（mmol/L，高钾警戒 > 5.0）',
      '   - 血红蛋白均值：avg(hemoglobin_g_dl)（g/dL）',
      '   - 高风险/极高风险占比：agg: "ratio", field: "high_risk_flag", numeratorEquals: 1',
      '4. 临床分析规范：',
      '   - 推荐配合 Pivot 区块以 kdigo_g_stage × albuminuria_stage 下推 DuckDB 交叉分期汇总。',
      '   - 对缺失 UACR 或钾离子记录保持 null -> “暂无记录”展示，并在 Query Profile 中暴露缺失计数。',
    ].join('\n'),
  },
  {
    id: 'app-quality-governance-and-packaging',
    title: '自定义应用质量体检、权限治理与安全导入导出 Playbook',
    category: 'governance',
    specialty: 'platform',
    summary: '应用发布前静态体检、跨 Epoch 留存规则、clinmesh.pack.v1 app-package 零隐私打包与 Fail-Closed 导入规范。',
    content: [
      'Playbook: app-quality-governance-and-packaging',
      '1. 跨 Epoch 留存与三档共享：',
      '   - built-in：官方内置只读模板，任何岗位均可浏览并一键 Fork 为个人草稿；',
      '   - personal：归属 Workspace + 当前 Actor，通过静态体检后本人即可发布自用；',
      '   - workspace：工作区共享，可指定 allowedRoles 白名单，须由 administrator 审批发布。',
      '   - 应用定义随 Workspace 跨 Epoch 持久留存，但运行期所有查询严格锁死当前活跃 Epoch 与当前登录 Actor 权限。',
      '2. 发布前三层体检（AppValidator）：核查 Manifest Schema、hisOperationCatalog 权限交集、查询语义、OpenUI AST 预算、TSX 静态安全、版本结构 Diff 与上游依赖影响面（Impact Analysis）。',
      '3. 双轨导出与 Fail-Closed 导入：',
      '   - 便携定义包（clinmesh.app-package.v1 / app-package）：仅含 Manifest、查询定义、可选源码与 SHA-256 校验，强制剥离一切患者行数据、Case Truth 与凭据；导入时先执行 SHA-256 与安全预检，确认后一律落为当前用户 personal 草稿，绝不自动提权为 workspace。',
      '   - 离线视图快照：单页静态 HTML / CSV / Markdown / JSON，自带零外链 CSP、数据血缘出处与临床免责声明。',
    ].join('\n'),
  },
] as const

export const CLINICAL_PLAYBOOK_BY_ID: ReadonlyMap<string, ClinicalPlaybookSummary> = new Map(
  CLINICAL_PLAYBOOK_CATALOG.map(item => [item.id, item]),
)

export function getClinicalPlaybookById(id: string): ClinicalPlaybookSummary | undefined {
  return CLINICAL_PLAYBOOK_BY_ID.get(id)
}

export function listClinicalPlaybooks(): readonly ClinicalPlaybookSummary[] {
  return CLINICAL_PLAYBOOK_CATALOG
}
