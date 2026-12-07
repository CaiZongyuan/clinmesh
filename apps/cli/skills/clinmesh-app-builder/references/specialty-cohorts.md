# ClinMesh Specialty Cohort Playbooks

Reference schemas, ratio measures, and missingness rules for the three built-in specialty analytics cohorts.

## 糖尿病与代谢专病队列

1. **数据源**：`specialty_diabetes_cohort`（基于 NIDDK/UCI 开源糖尿病临床数据集 + 去标识代谢指标扩展，`grain = patient_visit`）。
2. **关键维度（`dimensions`）**：`age_band`, `bmi_band`, `regimen_group`, `bp_stage`, `risk_tier`, `visit_quarter`。
3. **核心指标（`measures`）**：
   - 样本量：`count`（患者/访视例数）
   - 糖化血红蛋白均值：`avg(hba1c_pct)`（单位 `%`，常规成人控制目标 `< 7.0%`）
   - HbA1c 达标率：`agg: "ratio", field: "hba1c_pct", numeratorThresholdOp: "lt", numeratorThresholdValue: 7.0`（禁止对分组百分比再求平均）
   - 空腹血糖均值：`avg(glucose_mmol)`（`mmol/L`），BMI 均值：`avg(bmi)`，估算肾小球滤过率均值：`avg(egfr_ml_min)`
4. **临床分析规范**：
   - 始终通过 Query Profile 检查 `missingCounts`，缺失检验项界面必须显示“暂无记录”，严禁补零或隐式插值。
   - 合并 `eGFR < 60 mL/min/1.73m²` 或血压 `>= 140/90 mmHg` 的亚组应单列高危风险警示。
   - 任何药物剂量调整或随访方案推演均须标注“辅助分析，非正式医嘱”，并通过 `open-assistant` 转交临床工作台审批。

## 心血管与高血压专病队列

1. **数据源**：`specialty_cardiovascular_cohort`（源自 UCI Machine Learning Repository Cleveland Heart Disease 303 例开源 CC-BY-4.0 去标识队列，`grain = patient_assessment`）。
2. **关键维度（`dimensions`）**：`age_band`, `sex`, `chest_pain_type`, `bp_stage`, `risk_tier`。
3. **核心指标（`measures`）**：
   - 队列例数：`count`
   - 静息收缩压均值：`avg(resting_bp_mmhg)`（`mmHg`，参考控制线 `140 mmHg`）
   - 总胆固醇均值：`avg(cholesterol_mgdl)`（`mg/dL`）与估算 LDL-C 均值：`avg(ldl_mmol)`（`mmol/L`）
   - 冠心病/缺血阳性率：`agg: "ratio", field: "coronary_disease_flag", numeratorEquals: 1`
   - 血压控制达标率（`< 140 mmHg`）：`agg: "ratio", field: "resting_bp_mmhg", numeratorThresholdOp: "lt", numeratorThresholdValue: 140`
4. **临床分析规范**：
   - 展示 UCI CC-BY-4.0 数据出处（Lineage）与样本量 `N`，严禁将开源教学队列结果直接外推为本院真实发病率。
   - 对比本院实时就诊数据时，使用独立 `AnalyticalQuery` 绑定 `his_encounters` / `his_observations`，保持与开源队列显式分区对照。

## 慢性肾脏病 KDIGO 进展随访队列

1. **数据源**：`specialty_ckd_cohort`（对齐 UCI CKD 开源架构与 KDIGO 2024 分期体系，`grain = patient_followup`）。
2. **关键维度（`dimensions`）**：`kdigo_g_stage`, `albuminuria_stage`, `risk_tier`, `comorbidity_group`, `age_band`。
3. **核心指标（`measures`）**：
   - 队列例数：`count`
   - eGFR 均值：`avg(egfr_ml_min)`（`mL/min/1.73m²`，关注 `< 60` 与 `< 30` 阈值）
   - UACR 均值：`avg(uacr_mg_g)`（`mg/g`）与血清钾均值：`avg(potassium_mmol)`（`mmol/L`，高钾警戒 `> 5.0`）
   - 血红蛋白均值：`avg(hemoglobin_g_dl)`（`g/dL`）
   - 高风险/极高风险占比：`agg: "ratio", field: "high_risk_flag", numeratorEquals: 1`
4. **临床分析规范**：
   - 推荐配合 `pivot` 区块以 `kdigo_g_stage × albuminuria_stage` 下推 DuckDB 交叉分期汇总。
   - 对缺失 UACR 或钾离子记录保持 `null -> 暂无记录` 展示，并在 Query Profile 中暴露缺失计数。
