import {
  APP_MANIFEST_SCHEMA_VERSION,
  appPlatformCapabilitiesSchema,
  type AppManifest,
} from '@clinmesh/contracts/applications'
import { OPENUI_LIBRARY_VERSION } from '@clinmesh/contracts/openui'

export interface BuiltInAppTemplate {
  readonly appId: string
  readonly manifest: AppManifest
  readonly sourceFiles: Readonly<Record<string, string>>
}

const DIABETES_FOLLOWUP_OPENUI_PROGRAM = [
  'root = Col([heading, warn, card, note], "md")',
  '$targetA1c = 7.0',
  '$followupDays = 28',
  'heading = Title("个体控糖目标与复查情景推演", "md")',
  'warn = Callout("情景假设提示（非正式临床医嘱）", "以下参数用于专病随访沟通与风险分层推演，不会自动创建挂号、检验申请或处方。", "warning")',
  'card = Card("随访节奏与控糖阈值模拟", [sA1c, sDays, summary, btns], "纯前端局部状态联动，零网络请求")',
  'sA1c = Slider($targetA1c, 6.0, 8.5, "个体化 HbA1c 目标", 0.5, "%")',
  'sDays = Slider($followupDays, 14, 90, "建议复查周期", 7, "天")',
  'summary = Text("模拟方案：以 HbA1c < " + $targetA1c + "% 为阶段目标，若于 " + $followupDays + " 天后复诊，建议重点核查" + ($targetA1c <= 6.5 ? "低血糖风险与家庭指尖血糖谱" : "餐后血糖波动、血压及 UACR/eGFR 变化") + "。", "info")',
  'btns = Row([bStrict, bStd, bRelax, bReset], "sm", true)',
  'bStrict = Button("严格 (<6.5%)", Action([@Set($targetA1c, 6.5), @Set($followupDays, 21)]), "secondary")',
  'bStd = Button("标准 (<7.0%)", Action([@Set($targetA1c, 7.0), @Set($followupDays, 28)]), "secondary")',
  'bRelax = Button("老年宽松 (<8.0%)", Action([@Set($targetA1c, 8.0), @Set($followupDays, 56)]), "secondary")',
  'bReset = Button("重置默认", Action([@Reset($targetA1c, $followupDays)]), "ghost")',
  'note = Caption("基于 ClinMesh OpenUI Lang 1.0 声明式渲染，已嵌入专病应用宿主页面。")',
].join('\n')

const SANDBOX_TSX_METABOLIC_APP_SOURCE = `import React, { useMemo, useState } from 'react'
import {
  AppBadge,
  AppBarChart,
  AppButton,
  AppCard,
  AppSelect,
  AppSlider,
  AppStat,
  AppTable,
  useAppAction,
  useAppContext,
  useAppQuery,
} from '@clinmesh/app-sdk'

export default function MetabolicRiskSimulatorApp() {
  const ctx = useAppContext()
  const actions = useAppAction()
  const [riskFilter, setRiskFilter] = useState<string>('ALL')
  const [targetA1c, setTargetA1c] = useState<number>(7.0)
  const [sbpLimit, setSbpLimit] = useState<number>(140)

  const queryDef = useMemo(() => ({
    id: 'tsx_diabetes_by_regimen',
    title: '按降糖方案分层的开源糖尿病队列',
    model: 'specialty_diabetes_cohort' as const,
    dimensions: ['regimen_group'],
    measures: [
      { id: 'n', label: '队列例数', agg: 'count' as const },
      { id: 'avg_hba1c', label: 'HbA1c 均值', agg: 'avg' as const, field: 'hba1c_pct', unit: '%', precision: 2 },
      { id: 'avg_sbp', label: '收缩压均值', agg: 'avg' as const, field: 'systolic_bp', unit: 'mmHg', precision: 1 },
      { id: 'ctrl_rate', label: 'HbA1c 达标率', agg: 'ratio' as const, field: 'hba1c_pct', numeratorThresholdOp: 'lt' as const, numeratorThresholdValue: targetA1c, unit: '%', precision: 1 },
    ],
    filters: riskFilter === 'ALL'
      ? []
      : [{ field: 'risk_tier', op: 'eq' as const, value: riskFilter }],
    orderBy: [{ field: 'avg_hba1c', direction: 'desc' as const }],
    limit: 20,
  }), [riskFilter, targetA1c])

  const { data, loading, error, reload } = useAppQuery(queryDef)
  const rows = data?.rows ?? []
  const totalN = rows.reduce((acc, r) => acc + Number(r.n ?? 0), 0)
  const aboveTargetGroups = rows.filter(r => Number(r.avg_hba1c ?? 0) >= targetA1c || Number(r.avg_sbp ?? 0) >= sbpLimit).length

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <AppCard
        title="自定义 React 19 TSX 代谢风险模拟器（SEP-1865 隔离沙箱）"
        subtitle={\`当前工作区：\${ctx.workspaceId} · Epoch：\${ctx.epoch} · 角色：\${ctx.roleCode} · 数据源：DuckDB Parquet\`}
        badge={<AppBadge tone="info">React 19 Sandbox</AppBadge>}
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
          <AppSelect
            label="风险分层筛选"
            value={riskFilter}
            onChange={setRiskFilter}
            options={[
              { value: 'ALL', label: '全部分层' },
              { value: '高危', label: '仅看高危亚组' },
              { value: '中危', label: '仅看中危亚组' },
              { value: '低危', label: '仅看低危亚组' },
            ]}
          />
          <AppSlider
            label="动态 HbA1c 达标阈值"
            min={6.0}
            max={8.5}
            step={0.5}
            unit="%"
            value={targetA1c}
            onChange={setTargetA1c}
          />
          <AppSlider
            label="收缩压警戒线"
            min={120}
            max={160}
            step={5}
            unit="mmHg"
            value={sbpLimit}
            onChange={setSbpLimit}
          />
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
          <AppButton onClick={reload} variant="secondary">重新查询 DuckDB</AppButton>
          <AppButton
            onClick={() => actions.openAssistant(\`请结合开源糖尿病队列分析结果（HbA1c 阈值 \${targetA1c}%、收缩压警戒 \${sbpLimit} mmHg、筛选=\${riskFilter}，共 \${totalN} 例），总结重点干预策略与随访建议。\`,)}
          >
            交给临床助手生成解读
          </AppButton>
          <AppButton onClick={() => actions.navigateWorkspace('/consultation')} variant="outline">
            返回门诊工作台
          </AppButton>
        </div>
      </AppCard>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
        <AppStat label="当前筛得队列样本量 N" value={loading ? '…' : String(totalN)} unit="例" />
        <AppStat label="动态 HbA1c 阈值" value={targetA1c.toFixed(1)} unit="%" tone="info" />
        <AppStat label="超阈值方案组数" value={loading ? '…' : String(aboveTargetGroups)} unit="组" tone={aboveTargetGroups > 0 ? 'warning' : 'success'} />
        <AppStat label="查询耗时 / 缓存" value={data ? \`\${data.profile.durationMs.toFixed(1)} ms\` : '—'} unit={data?.profile.cacheHit ? 'Cache Hit' : 'Live Scan'} />
      </div>

      {error ? (
        <AppCard title="查询异常" badge={<AppBadge tone="danger">Error</AppBadge>}>
          <div style={{ fontSize: 12 }}>{error}</div>
        </AppCard>
      ) : null}

      <AppCard title="各降糖方案组 HbA1c 达标率（由服务端 DuckDB 动态重算 ratio）">
        <AppBarChart
          items={rows.map(r => ({
            label: String(r.regimen_group ?? '未分组'),
            value: Number(r.ctrl_rate ?? 0),
            unit: '%',
          }))}
          referenceValue={60}
          referenceLabel="60% 群体达标基线"
        />
      </AppCard>

      <AppCard title="分组指标明细（只读）">
        <AppTable
          columns={[
            { key: 'regimen_group', label: '降糖方案组' },
            { key: 'n', label: '例数 (N)', numeric: true },
            { key: 'avg_hba1c', label: 'HbA1c 均值 (%)', numeric: true },
            { key: 'avg_sbp', label: '收缩压均值 (mmHg)', numeric: true },
            { key: 'ctrl_rate', label: \`达标率 (<\${targetA1c}%)\`, numeric: true },
          ]}
          rows={rows}
        />
      </AppCard>
    </div>
  )
}
`

/**
 * 4 built-in Clinical Application templates shipped out of the box (read-only built-in; 1-click Fork).
 * Zero hardcoded Disease Pack IDs — matched Disease Packs are resolved dynamically by specialty at runtime.
 */
export const BUILT_IN_APP_TEMPLATES: readonly BuiltInAppTemplate[] = [
  {
    appId: 'app-builtin-diabetes-center',
    manifest: {
      schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
      slug: 'diabetes-metabolic-center',
      title: '糖尿病与代谢专病管理中心',
      subtitle: '开源代谢队列 DuckDB 语义分析 + OpenUI 个体随访推演 + 专病 Playbook',
      description: '融合开源糖尿病队列（NIDDK/UCI 派生）DuckDB 语义分析、交互透视表、本院实时就诊对照及 OpenUI Lang 1.0 控糖情景推演的多页原生 React 专病工作台；只读消费专病规则，绝不改写 Disease Pack。',
      specialty: 'endocrinology',
      tags: ['内分泌', '糖尿病', '开源队列', 'OpenUI', 'DuckDB'],
      runtimeMode: 'host-native',
      allowedRoles: [],
      declaredOperations: [],
      capabilities: appPlatformCapabilitiesSchema.parse({}),
      clinicalDisclaimer: '本专病应用结合开源去标识教学队列与当前仿真 Epoch 只读数据，仅供临床分析与教学演示，不构成正式医疗诊断或处方。',
      dependencies: {
        openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
        datasetModels: ['specialty_diabetes_cohort', 'his_encounters'],
        catalogDatasets: [],
        diseasePackSpecialties: ['endocrinology'],
        playbookIds: ['specialty-diabetes-metabolic-cohort', 'app-builder-manifest-authoring'],
      },
      queries: [
        {
          id: 'dm_kpi_overview',
          title: '糖尿病队列总体控制概览',
          model: 'specialty_diabetes_cohort',
          dimensions: [],
          measures: [
            { id: 'total_n', label: '队列总例数', agg: 'count' },
            { id: 'avg_hba1c', label: 'HbA1c 均值', agg: 'avg', field: 'hba1c_pct', unit: '%', precision: 2 },
            { id: 'hba1c_ctrl_rate', label: 'HbA1c 达标率 (<7.0%)', agg: 'ratio', field: 'hba1c_pct', numeratorThresholdOp: 'lt', numeratorThresholdValue: 7.0, unit: '%', precision: 1 },
            { id: 'avg_egfr', label: 'eGFR 均值', agg: 'avg', field: 'egfr_ml_min', unit: 'mL/min/1.73m²', precision: 1 },
          ],
          filters: [],
          orderBy: [],
          limit: 1,
        },
        {
          id: 'dm_by_quarter',
          title: '各随访季度血糖与达标率趋势',
          model: 'specialty_diabetes_cohort',
          dimensions: ['visit_quarter'],
          measures: [
            { id: 'n', label: '随访例数', agg: 'count' },
            { id: 'avg_hba1c', label: 'HbA1c 均值', agg: 'avg', field: 'hba1c_pct', unit: '%', precision: 2 },
            { id: 'hba1c_ctrl_rate', label: 'HbA1c 达标率', agg: 'ratio', field: 'hba1c_pct', numeratorThresholdOp: 'lt', numeratorThresholdValue: 7.0, unit: '%', precision: 1 },
          ],
          filters: [],
          orderBy: [{ field: 'visit_quarter', direction: 'asc' }],
          limit: 16,
        },
        {
          id: 'dm_by_regimen',
          title: '不同降糖方案组代谢指标对比',
          model: 'specialty_diabetes_cohort',
          dimensions: ['regimen_group'],
          measures: [
            { id: 'n', label: '例数', agg: 'count' },
            { id: 'avg_hba1c', label: 'HbA1c 均值 (%)', agg: 'avg', field: 'hba1c_pct', precision: 2 },
            { id: 'avg_glucose', label: '空腹血糖 (mmol/L)', agg: 'avg', field: 'glucose_mmol', precision: 2 },
            { id: 'avg_bmi', label: 'BMI (kg/m²)', agg: 'avg', field: 'bmi', precision: 1 },
            { id: 'ctrl_rate', label: '达标率 (%)', agg: 'ratio', field: 'hba1c_pct', numeratorThresholdOp: 'lt', numeratorThresholdValue: 7.0, precision: 1 },
          ],
          filters: [],
          orderBy: [{ field: 'n', direction: 'desc' }],
          limit: 20,
        },
        {
          id: 'dm_high_risk_samples',
          title: '高危代谢亚组样本明细（含缺失值保留）',
          model: 'specialty_diabetes_cohort',
          dimensions: [],
          measures: [],
          selectFields: ['cohort_record_id', 'age_band', 'bmi', 'glucose_mmol', 'hba1c_pct', 'systolic_bp', 'egfr_ml_min', 'regimen_group', 'risk_tier'],
          filters: [{ field: 'risk_tier', op: 'eq', value: '高危' }],
          orderBy: [{ field: 'hba1c_pct', direction: 'desc' }],
          limit: 80,
        },
        {
          id: 'his_live_encounters_summary',
          title: '本院当前 Epoch 实时就诊分布',
          model: 'his_encounters',
          dimensions: ['care_setting', 'status'],
          measures: [{ id: 'encounter_count', label: '就诊次数', agg: 'count' }],
          filters: [],
          orderBy: [{ field: 'encounter_count', direction: 'desc' }],
          limit: 20,
        },
      ],
      pages: [
        {
          id: 'overview',
          title: '专病总览',
          description: '关键控制率 KPI、季度趋势图与降糖方案分层对比（Query Consolidation 自动合并扫描）',
          icon: 'activity',
          blocks: [
            {
              id: 'kpi-top',
              type: 'kpi-grid',
              title: '开源糖尿病队列核心指标（DuckDB 语义编译 · 防均值再平均）',
              queryId: 'dm_kpi_overview',
              items: [
                { label: '队列总例数 N', field: 'total_n', unit: '例', format: 'integer' },
                { label: 'HbA1c 均值', field: 'avg_hba1c', unit: '%', tone: 'info', targetHint: '目标 < 7.0%' },
                { label: 'HbA1c 达标率', field: 'hba1c_ctrl_rate', unit: '%', tone: 'success', format: 'percent', targetHint: 'SUM/COUNT 严格比率' },
                { label: 'eGFR 均值', field: 'avg_egfr', unit: 'mL/min/1.73m²', targetHint: '关注 < 60 风险' },
              ],
            },
            {
              id: 'chart-quarter',
              type: 'chart',
              title: '随访季度 HbA1c 均值变化趋势',
              description: '支持一键导出 Vega-Lite 声明式图表规范或查看 DuckDB Query Profile / 数据血缘',
              queryId: 'dm_by_quarter',
              kind: 'line',
              xField: 'visit_quarter',
              yUnit: '%',
              series: [{ field: 'avg_hba1c', label: 'HbA1c 均值', unit: '%' }],
              referenceLines: [{ value: 7.0, label: '达标上限 7.0%', tone: 'warning' }],
            },
            {
              id: 'table-regimen',
              type: 'data-table',
              title: '各降糖方案组代谢表现对比',
              queryId: 'dm_by_regimen',
              searchable: true,
              columns: [
                { key: 'regimen_group', label: '降糖方案组' },
                { key: 'n', label: '例数 (N)', numeric: true },
                { key: 'avg_hba1c', label: 'HbA1c 均值 (%)', numeric: true },
                { key: 'avg_glucose', label: '空腹血糖 (mmol/L)', numeric: true },
                { key: 'avg_bmi', label: 'BMI', numeric: true },
                { key: 'ctrl_rate', label: 'HbA1c 达标率 (%)', numeric: true },
              ],
            },
          ],
        },
        {
          id: 'cohort-explorer',
          title: '队列透视与明细',
          description: '下推 DuckDB 的多维透视分析与高危亚组记录（缺失值显示“暂无记录”）',
          icon: 'table',
          blocks: [
            {
              id: 'pivot-dm',
              type: 'pivot',
              title: '糖尿病队列多维透视分析（下推 DuckDB SQL）',
              description: '自由切换行/列分层维度与聚合指标，所有计算在服务端 DuckDB 完成。',
              model: 'specialty_diabetes_cohort',
              defaultRowDimension: 'bmi_band',
              defaultColDimension: 'risk_tier',
              defaultMeasure: { id: 'avg_hba1c', label: 'HbA1c 均值 (%)', agg: 'avg', field: 'hba1c_pct', precision: 2 },
              allowedDimensions: ['age_band', 'bmi_band', 'bp_stage', 'regimen_group', 'risk_tier', 'visit_quarter'],
              allowedMeasures: [
                { id: 'avg_hba1c', label: 'HbA1c 均值 (%)', agg: 'avg', field: 'hba1c_pct', precision: 2 },
                { id: 'hba1c_ctrl', label: 'HbA1c 达标率 (%)', agg: 'ratio', field: 'hba1c_pct', numeratorThresholdOp: 'lt', numeratorThresholdValue: 7.0, precision: 1 },
                { id: 'avg_egfr', label: 'eGFR 均值', agg: 'avg', field: 'egfr_ml_min', precision: 1 },
                { id: 'n', label: '例数 (N)', agg: 'count' },
              ],
            },
            {
              id: 'table-high-risk',
              type: 'data-table',
              title: '高危代谢亚组个体记录（去标识）',
              queryId: 'dm_high_risk_samples',
              searchable: true,
              columns: [
                { key: 'cohort_record_id', label: '样本编号' },
                { key: 'age_band', label: '年龄分层' },
                { key: 'bmi', label: 'BMI', numeric: true },
                { key: 'glucose_mmol', label: '空腹血糖', numeric: true },
                { key: 'hba1c_pct', label: 'HbA1c (%)', numeric: true },
                { key: 'systolic_bp', label: '收缩压', numeric: true },
                { key: 'egfr_ml_min', label: 'eGFR', numeric: true },
                { key: 'regimen_group', label: '方案组' },
              ],
            },
            {
              id: 'table-his-live',
              type: 'data-table',
              title: '本院当前 Epoch 实时就诊对照（Live HIS View）',
              queryId: 'his_live_encounters_summary',
              searchable: false,
              emptyText: '当前仿真 Epoch 暂无就诊记录，可在门诊/住院工作台创建病例后实时刷新。',
              columns: [
                { key: 'care_setting', label: '就诊场景' },
                { key: 'status', label: '状态' },
                { key: 'encounter_count', label: '就诊例数', numeric: true },
              ],
            },
          ],
        },
        {
          id: 'openui-simulator',
          title: '随访情景推演',
          description: '嵌入 OpenUI Lang 1.0 声明式交互卡片，并支持一键交由临床助手或查阅专病 Playbook',
          icon: 'sparkles',
          blocks: [
            {
              id: 'openui-dm-planner',
              type: 'openui',
              title: '个体控糖目标与复查情景推演',
              program: DIABETES_FOLLOWUP_OPENUI_PROGRAM,
              libraryVersion: OPENUI_LIBRARY_VERSION,
              sources: [
                { kind: 'assumption', label: '个体化控糖与复查间隔情景推演参数（非正式医嘱）' },
              ],
            },
            {
              id: 'actions-dm',
              type: 'action-bar',
              title: '合规工作台联动与 Playbook',
              actions: [
                {
                  id: 'act-dm-playbook',
                  label: '查看糖尿病专病分析 Playbook',
                  kind: 'read-playbook',
                  target: 'specialty-diabetes-metabolic-cohort',
                  variant: 'secondary',
                },
                {
                  id: 'act-dm-assistant',
                  label: '在聊天空间请助手深度解读',
                  kind: 'open-assistant',
                  target: '/chat',
                  prompt: '请先阅读 specialty-diabetes-metabolic-cohort Playbook，并结合当前开源糖尿病队列的高危亚组与 HbA1c 控制率，总结分层次随访与肾保护关注点。',
                  variant: 'default',
                },
                {
                  id: 'act-dm-consultation',
                  label: '前往门诊医生工作台',
                  kind: 'navigate-workspace',
                  target: '/consultation',
                  variant: 'outline',
                },
              ],
            },
          ],
        },
      ],
    },
    sourceFiles: {},
  },
  {
    appId: 'app-builtin-cardio-cohort',
    manifest: {
      schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
      slug: 'cardiovascular-hypertension-analytics',
      title: '心血管与高血压队列分析器',
      subtitle: '基于 UCI Cleveland Heart Disease (CC-BY-4.0) 开源队列的血压/血脂/胸痛分层分析',
      description: '展示真实开源心血管临床队列（UCI Cleveland）的胸痛表型阳性率、静息收缩压控制率、LDL-C 分层以及本院实时诊断对照。',
      specialty: 'cardiology',
      tags: ['心内科', '高血压', 'UCI 开源数据', 'Vega-Lite'],
      runtimeMode: 'host-native',
      allowedRoles: [],
      declaredOperations: [],
      capabilities: appPlatformCapabilitiesSchema.parse({}),
      clinicalDisclaimer: 'UCI Heart Disease (Cleveland) 队列遵循 CC-BY-4.0 许可，仅用于临床分析教学与算法验证，严禁直接外推为本院真实人群流行病学数据。',
      dependencies: {
        openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
        datasetModels: ['specialty_cardiovascular_cohort', 'his_diagnoses'],
        catalogDatasets: [],
        diseasePackSpecialties: ['cardiology'],
        playbookIds: ['specialty-cardiovascular-risk-cohort'],
      },
      queries: [
        {
          id: 'cv_kpi',
          title: '心血管队列总体指标',
          model: 'specialty_cardiovascular_cohort',
          dimensions: [],
          measures: [
            { id: 'total_n', label: '队列总例数', agg: 'count' },
            { id: 'avg_sbp', label: '静息收缩压均值', agg: 'avg', field: 'resting_bp_mmhg', unit: 'mmHg', precision: 1 },
            { id: 'bp_ctrl_rate', label: '血压控制率 (<140)', agg: 'ratio', field: 'resting_bp_mmhg', numeratorThresholdOp: 'lt', numeratorThresholdValue: 140, unit: '%', precision: 1 },
            { id: 'cad_pos_rate', label: '缺血/冠脉阳性率', agg: 'ratio', field: 'coronary_disease_flag', numeratorEquals: 1, unit: '%', precision: 1 },
          ],
          filters: [],
          orderBy: [],
          limit: 1,
        },
        {
          id: 'cv_by_chest_pain',
          title: '按胸痛表型分层的阳性率与血压',
          model: 'specialty_cardiovascular_cohort',
          dimensions: ['chest_pain_type'],
          measures: [
            { id: 'n', label: '例数', agg: 'count' },
            { id: 'cad_pos_rate', label: '冠脉阳性率 (%)', agg: 'ratio', field: 'coronary_disease_flag', numeratorEquals: 1, precision: 1 },
            { id: 'avg_sbp', label: '静息收缩压均值', agg: 'avg', field: 'resting_bp_mmhg', precision: 1 },
            { id: 'avg_ldl', label: 'LDL-C 均值 (mmol/L)', agg: 'avg', field: 'ldl_mmol', precision: 2 },
          ],
          filters: [],
          orderBy: [{ field: 'cad_pos_rate', direction: 'desc' }],
          limit: 10,
        },
        {
          id: 'cv_by_age',
          title: '按年龄分层的收缩压与胆固醇',
          model: 'specialty_cardiovascular_cohort',
          dimensions: ['age_band'],
          measures: [
            { id: 'n', label: '例数', agg: 'count' },
            { id: 'avg_sbp', label: '静息收缩压', agg: 'avg', field: 'resting_bp_mmhg', precision: 1 },
            { id: 'avg_chol', label: '总胆固醇', agg: 'avg', field: 'cholesterol_mgdl', precision: 1 },
          ],
          filters: [],
          orderBy: [{ field: 'age_band', direction: 'asc' }],
          limit: 12,
        },
      ],
      pages: [
        {
          id: 'summary',
          title: '队列看板',
          icon: 'chart',
          blocks: [
            {
              id: 'cv-kpis',
              type: 'kpi-grid',
              title: 'UCI Cleveland 心血管开源队列总览',
              queryId: 'cv_kpi',
              items: [
                { label: '样本量 N', field: 'total_n', unit: '例', format: 'integer' },
                { label: '静息收缩压均值', field: 'avg_sbp', unit: 'mmHg', tone: 'info' },
                { label: '血压控制率 (<140)', field: 'bp_ctrl_rate', unit: '%', tone: 'success', format: 'percent' },
                { label: '冠脉阳性占比', field: 'cad_pos_rate', unit: '%', tone: 'warning', format: 'percent' },
              ],
            },
            {
              id: 'cv-chart-cp',
              type: 'chart',
              title: '不同胸痛表型的冠脉阳性率 (%)',
              queryId: 'cv_by_chest_pain',
              kind: 'bar',
              xField: 'chest_pain_type',
              yUnit: '%',
              series: [{ field: 'cad_pos_rate', label: '冠脉阳性率', unit: '%' }],
              referenceLines: [{ value: 50, label: '50% 高风险参考线', tone: 'danger' }],
            },
            {
              id: 'cv-table-age',
              type: 'data-table',
              title: '各年龄段血压与血脂分布',
              queryId: 'cv_by_age',
              searchable: false,
              columns: [
                { key: 'age_band', label: '年龄段' },
                { key: 'n', label: '例数', numeric: true },
                { key: 'avg_sbp', label: '静息收缩压 (mmHg)', numeric: true },
                { key: 'avg_chol', label: '总胆固醇 (mg/dL)', numeric: true },
              ],
            },
          ],
        },
        {
          id: 'pivot',
          title: '多维交叉透视',
          icon: 'table',
          blocks: [
            {
              id: 'cv-pivot',
              type: 'pivot',
              title: '胸痛表型 × 血压分级透视分析',
              model: 'specialty_cardiovascular_cohort',
              defaultRowDimension: 'chest_pain_type',
              defaultColDimension: 'bp_stage',
              defaultMeasure: { id: 'cad_pos_rate', label: '冠脉阳性率 (%)', agg: 'ratio', field: 'coronary_disease_flag', numeratorEquals: 1, precision: 1 },
              allowedDimensions: ['chest_pain_type', 'bp_stage', 'age_band', 'sex', 'risk_tier'],
              allowedMeasures: [
                { id: 'cad_pos_rate', label: '冠脉阳性率 (%)', agg: 'ratio', field: 'coronary_disease_flag', numeratorEquals: 1, precision: 1 },
                { id: 'avg_sbp', label: '静息收缩压均值', agg: 'avg', field: 'resting_bp_mmhg', precision: 1 },
                { id: 'n', label: '例数 (N)', agg: 'count' },
              ],
            },
            {
              id: 'cv-actions',
              type: 'action-bar',
              title: '专病协作入口',
              actions: [
                {
                  id: 'cv-pb',
                  label: '阅读心血管队列 Playbook',
                  kind: 'read-playbook',
                  target: 'specialty-cardiovascular-risk-cohort',
                  variant: 'secondary',
                },
                {
                  id: 'cv-ask',
                  label: '向临床助手发起队列追问',
                  kind: 'open-assistant',
                  target: '/chat',
                  prompt: '请基于 UCI Cleveland 心血管开源队列数据，分析无症状胸痛与典型心绞痛亚组的血压/血脂特征及临床分层关注点。',
                },
              ],
            },
          ],
        },
      ],
    },
    sourceFiles: {},
  },
  {
    appId: 'app-builtin-ckd-staging',
    manifest: {
      schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
      slug: 'ckd-kdigo-staging-board',
      title: '慢性肾脏病（CKD）KDIGO 分期看板',
      subtitle: 'KDIGO G1–G5 × A1–A3 交叉风险矩阵、eGFR/UACR 监测与缺失值质量剖析',
      description: '面向肾内科与慢病随访的只读分析应用，演示 DuckDB 交叉分期透视与缺失检验项透明披露（绝不补零）。',
      specialty: 'nephrology',
      tags: ['肾内科', 'CKD', 'KDIGO', '缺失值审计'],
      runtimeMode: 'host-native',
      allowedRoles: [],
      declaredOperations: [],
      capabilities: appPlatformCapabilitiesSchema.parse({}),
      clinicalDisclaimer: 'CKD 风险分期队列用于教学与数据分析演示，实际诊疗请以患者最新肾功能与电解质化验单为准。',
      dependencies: {
        openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
        datasetModels: ['specialty_ckd_cohort'],
        catalogDatasets: [],
        diseasePackSpecialties: ['nephrology', 'endocrinology'],
        playbookIds: ['specialty-ckd-renal-progression'],
      },
      queries: [
        {
          id: 'ckd_kpi',
          title: 'CKD 队列核心指标',
          model: 'specialty_ckd_cohort',
          dimensions: [],
          measures: [
            { id: 'total_n', label: '随访队列总例数', agg: 'count' },
            { id: 'avg_egfr', label: 'eGFR 均值', agg: 'avg', field: 'egfr_ml_min', unit: 'mL/min/1.73m²', precision: 1 },
            { id: 'avg_k', label: '血钾均值', agg: 'avg', field: 'potassium_mmol', unit: 'mmol/L', precision: 2 },
            { id: 'high_risk_pct', label: '高/极高危占比', agg: 'ratio', field: 'high_risk_flag', numeratorEquals: 1, unit: '%', precision: 1 },
          ],
          filters: [],
          orderBy: [],
          limit: 1,
        },
        {
          id: 'ckd_by_gstage',
          title: '按 KDIGO G 分期统计 eGFR 与血红蛋白',
          model: 'specialty_ckd_cohort',
          dimensions: ['kdigo_g_stage'],
          measures: [
            { id: 'n', label: '例数', agg: 'count' },
            { id: 'avg_egfr', label: 'eGFR 均值', agg: 'avg', field: 'egfr_ml_min', precision: 1 },
            { id: 'avg_uacr', label: 'UACR 均值 (mg/g)', agg: 'avg', field: 'uacr_mg_g', precision: 1 },
            { id: 'avg_hb', label: '血红蛋白 (g/dL)', agg: 'avg', field: 'hemoglobin_g_dl', precision: 1 },
          ],
          filters: [],
          orderBy: [{ field: 'kdigo_g_stage', direction: 'asc' }],
          limit: 10,
        },
      ],
      pages: [
        {
          id: 'staging',
          title: 'KDIGO 分期分析',
          icon: 'shield',
          blocks: [
            {
              id: 'ckd-kpis',
              type: 'kpi-grid',
              title: 'CKD 随访队列总览',
              queryId: 'ckd_kpi',
              items: [
                { label: '样本量 N', field: 'total_n', unit: '例', format: 'integer' },
                { label: 'eGFR 均值', field: 'avg_egfr', unit: 'mL/min/1.73m²', tone: 'info' },
                { label: '血钾均值', field: 'avg_k', unit: 'mmol/L', targetHint: '警戒 > 5.0' },
                { label: '高/极高危占比', field: 'high_risk_pct', unit: '%', tone: 'warning', format: 'percent' },
              ],
            },
            {
              id: 'ckd-chart-g',
              type: 'chart',
              title: '各 KDIGO G 分期 eGFR 均值趋势',
              queryId: 'ckd_by_gstage',
              kind: 'bar',
              xField: 'kdigo_g_stage',
              yUnit: 'mL/min',
              series: [{ field: 'avg_egfr', label: 'eGFR 均值', unit: 'mL/min' }],
              referenceLines: [
                { value: 60, label: 'G3a 临界 60', tone: 'warning' },
                { value: 30, label: 'G4 临界 30', tone: 'danger' },
              ],
            },
            {
              id: 'ckd-pivot-kdigo',
              type: 'pivot',
              title: 'KDIGO G 分期 × 白蛋白尿 A 分期交叉矩阵（DuckDB 下推）',
              model: 'specialty_ckd_cohort',
              defaultRowDimension: 'kdigo_g_stage',
              defaultColDimension: 'albuminuria_stage',
              defaultMeasure: { id: 'n', label: '例数 (N)', agg: 'count' },
              allowedDimensions: ['kdigo_g_stage', 'albuminuria_stage', 'risk_tier', 'comorbidity_group', 'age_band'],
              allowedMeasures: [
                { id: 'n', label: '例数 (N)', agg: 'count' },
                { id: 'avg_egfr', label: 'eGFR 均值', agg: 'avg', field: 'egfr_ml_min', precision: 1 },
                { id: 'avg_k', label: '血钾均值 (mmol/L)', agg: 'avg', field: 'potassium_mmol', precision: 2 },
                { id: 'high_risk_pct', label: '高危占比 (%)', agg: 'ratio', field: 'high_risk_flag', numeratorEquals: 1, precision: 1 },
              ],
            },
          ],
        },
      ],
    },
    sourceFiles: {},
  },
  {
    appId: 'app-builtin-tsx-metabolic-sim',
    manifest: {
      schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
      slug: 'sandbox-tsx-metabolic-simulator',
      title: '自定义 React 19 TSX 代谢风险模拟器',
      subtitle: 'Phase 4 隔离编译 React TSX 单包 + MCP Apps (SEP-1865) App Bridge 实时查询 DuckDB',
      description: '展示 AI 自由编写的 React 19 TSX 应用如何经服务端 esbuild 静态安全扫描并预编译为零外链单包，在 opaque-origin 沙箱内通过 SEP-1865 JSON-RPC App Bridge 实时查询 DuckDB 专病队列，并支持一键导出干净 React 源码毕业。',
      specialty: 'endocrinology',
      tags: ['React 19 TSX', 'esbuild', 'MCP Apps SEP-1865', '沙箱示例'],
      runtimeMode: 'sandbox-tsx',
      allowedRoles: [],
      declaredOperations: [],
      capabilities: appPlatformCapabilitiesSchema.parse({}),
      clinicalDisclaimer: '此隔离沙箱 React 19 TSX 应用运行在零外链、无 Cookie 的安全容器中，仅经 App Bridge 执行只读分析查询。',
      dependencies: {
        openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
        datasetModels: ['specialty_diabetes_cohort'],
        catalogDatasets: [],
        diseasePackSpecialties: ['endocrinology'],
        playbookIds: ['app-builder-sandbox-tsx', 'specialty-diabetes-metabolic-cohort'],
      },
      queries: [],
      pages: [
        {
          id: 'simulator',
          title: 'React 19 TSX 模拟器',
          description: '由 esbuild 实时编译 src/App.tsx 并通过 MessagePort SEP-1865 App Bridge 通信',
          icon: 'code',
          blocks: [
            {
              id: 'tsx-main',
              type: 'sandbox-tsx',
              title: '代谢风险动态模拟器 (src/App.tsx)',
              entryFile: 'src/App.tsx',
              minHeightPx: 620,
            },
          ],
        },
      ],
    },
    sourceFiles: {
      'src/App.tsx': SANDBOX_TSX_METABOLIC_APP_SOURCE,
    },
  },
  {
    appId: 'app-builtin-cardiorenal-evidence-hub',
    manifest: {
      schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
      slug: 'cardiorenal-evidence-hub',
      title: '心肾代谢队列与循证证据一体化工作台',
      subtitle: '组合应用示范：Data Studio 队列透视 × 临床科研证据与项目 × 本地指南/文献检索',
      description: '官方组合应用模板，演示自定义临床应用如何在一个视图内联动数据工作室队列探索、探索性科研证据库与医学指南检索（严格遵守最小权限能力声明与探索性科研防火墙）。',
      specialty: 'cardiology',
      tags: ['组合应用', '心肾代谢', '循证证据', 'Data + Research'],
      runtimeMode: 'host-native',
      allowedRoles: [],
      declaredOperations: [],
      capabilities: {
        analytics: {
          enabled: true,
          allowedDatasetKeys: [],
          allowMosaicSql: false,
          requireObservedOnly: false,
        },
        research: {
          enabled: true,
          scopes: ['projects', 'evidence', 'bundles', 'wiki', 'radar'],
          allowedProjectIds: [],
        },
        retrieval: {
          enabled: true,
          allowedModes: ['fast', 'balanced'],
          allowExternalProviders: false,
          allowedProviders: [],
        },
        compute: {
          enabled: false,
          scopes: [],
        },
      },
      clinicalDisclaimer: '本组合应用集成模拟/开源分析队列与探索性科研文献证据，严禁直接替代正式临床诊断与处方决策。',
      dependencies: {
        openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
        datasetModels: ['specialty_diabetes_cohort', 'specialty_ckd_cohort'],
        catalogDatasets: [],
        diseasePackSpecialties: ['endocrinology', 'cardiology', 'nephrology'],
        playbookIds: ['specialty-diabetes-metabolic-cohort', 'specialty-ckd-renal-progression'],
      },
      queries: [
        {
          id: 'cr_metabolic_overview',
          title: '心肾代谢联合队列概览',
          datasetKey: 'specialty_diabetes_cohort',
          dimensions: ['risk_tier'],
          measures: [
            { id: 'n', label: '例数', agg: 'count' },
            { id: 'avg_hba1c', label: 'HbA1c 均值 (%)', agg: 'avg', field: 'hba1c_pct', precision: 2 },
            { id: 'avg_egfr', label: 'eGFR 均值', agg: 'avg', field: 'egfr_ml_min', precision: 1 },
          ],
          filters: [],
          orderBy: [{ field: 'n', direction: 'desc' }],
          limit: 12,
        },
      ],
      pages: [
        {
          id: 'cohort-evidence',
          title: '队列与循证联动',
          description: '一站式浏览队列分层探索、科研项目/证据摘要与离线医学指南检索',
          icon: 'activity',
          blocks: [
            {
              id: 'cr-kpi',
              type: 'kpi-grid',
              title: '心肾代谢风险分层指标',
              queryId: 'cr_metabolic_overview',
              items: [
                { label: '高风险分层例数', field: 'n', unit: '例', format: 'integer', tone: 'info' },
                { label: 'HbA1c 均值', field: 'avg_hba1c', unit: '%', tone: 'warning' },
                { label: 'eGFR 均值', field: 'avg_egfr', unit: 'mL/min/1.73m²', tone: 'success' },
              ],
            },
            {
              id: 'cr-explorer',
              type: 'dataset-explorer',
              title: '心肾代谢队列交互透视（Data Studio 引擎下推）',
              datasetKey: 'specialty_diabetes_cohort',
              switchableDatasetKeys: ['specialty_diabetes_cohort', 'specialty_ckd_cohort', 'specialty_cardiovascular_cohort'],
              defaultView: 'perspective',
              allowedViews: ['perspective', 'table'],
              perspectiveConfig: {
                groupBy: ['risk_tier'],
                splitBy: [],
                columns: ['hba1c_pct', 'egfr_ml_min', 'systolic_bp'],
                aggregates: { hba1c_pct: 'avg', egfr_ml_min: 'avg', systolic_bp: 'avg' },
                filters: [],
                sort: [{ column: 'hba1c_pct', direction: 'desc' }],
                limit: 50,
                offset: 0,
              },
              heightPx: 300,
            },
            {
              id: 'cr-research',
              type: 'research-evidence',
              title: '工作区临床科研证据与项目（探索性科研层）',
              mode: 'evidence-list',
              limit: 8,
              showPicoDetails: true,
            },
            {
              id: 'cr-retrieval',
              type: 'retrieval-feed',
              title: '心肾代谢医学指南与循证文献快检',
              source: 'search',
              defaultQuery: '糖尿病 慢性肾脏病 SGLT2 指南',
              mode: 'fast',
              scenario: 'clinical',
              radarStatus: 'all',
              limit: 8,
              allowUserQuery: true,
            },
            {
              id: 'cr-actions',
              type: 'action-bar',
              title: '跨空间深度协作入口',
              actions: [
                {
                  id: 'cr-go-data',
                  label: '在数据工作室深度探索',
                  kind: 'navigate-workspace',
                  target: '/data',
                  variant: 'outline',
                },
                {
                  id: 'cr-go-research',
                  label: '前往临床科研发起课题',
                  kind: 'navigate-workspace',
                  target: '/research',
                  variant: 'outline',
                },
                {
                  id: 'cr-ask-agent',
                  label: '请临床助手综合解读队列与最新指南',
                  kind: 'open-assistant',
                  target: '/chat',
                  prompt: '请结合当前心肾代谢队列的 HbA1c 与 eGFR 分层数据，以及本地指南检索结果，给出下一步科研假设与随访质控建议。',
                },
              ],
            },
          ],
        },
      ],
    },
    sourceFiles: {},
  },
] as const
