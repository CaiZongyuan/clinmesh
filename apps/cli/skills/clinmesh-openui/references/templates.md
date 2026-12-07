# Verified `cm-openui-v2` Templates & Negative Anti-Patterns

Every `openui` fenced block below is automatically compiled by `apps/cli/tests/skill-commands.test.ts` against `validateClinMeshOpenUiProgram(..., { libraryVersion: "cm-openui-v2" })`.

## Template 1: Multi-Tab Clinical Lab & Attainment Summary

```openui
root = Col([heading, tabs, actions, disclaimer], "md")
$activeTab = "trend"
heading = Title("心肾代谢随访核心指标总览", "md")
tabs = Tabs([tabTrend, tabProfile], $activeTab, "line")
tabTrend = TabItem("trend", "趋势与达标", [kpis, prog, chart], "核心")
tabProfile = TabItem("profile", "结构化摘要", [kv, evidence], "循证")
kpis = Grid([mA1c, mEgfr], 2, "sm")
mA1c = Metric("HbA1c", 6.8, "%", "-0.4%", "success")
mEgfr = Metric("eGFR", 64, "mL/min/1.73m²", "稳定", "info")
prog = Progress("队列 HbA1c 达标率 (<7.0%)", 68, 100, "68%", "success", "n = 120 例随访样本")
chart = Chart("HbA1c 与 eGFR 双轴趋势", "line", ["09月", "10月", "11月"], [{name: "HbA1c", values: [7.4, 7.1, 6.8], colorToken: "chart-1", yAxisId: "y"}, {name: "eGFR", values: [61, 63, 64], colorToken: "chart-2", yAxisId: "y1"}], "%", 4.0, 7.0, {secondaryUnit: "mL/min", showReferenceBand: true, referenceBandLabel: "控制目标带"})
kv = KeyValue([{label: "随访策略", value: "3 个月复查肾功+糖化"}, {label: "UACR 最新值", value: null, unit: "mg/g", tone: "muted"}], 2, true)
evidence = EvidenceCard("KDIGO 2024 CKD 合并糖尿病管理建议", "KDIGO 2024", "对 eGFR >= 20 的 T2DM 合并 CKD 患者建议评估 SGLT2i 心肾保护获益。", "intl-guideline", "1A", {population: "T2DM 合并 CKD", intervention: "SGLT2i", outcome: "延缓肾病进展"}, "Ch.4.1", "verified-guideline")
actions = Row([navData, askFollowup], "sm", true)
navData = NavButton("前往数据工作室深度探索", "/data", "outline")
askFollowup = AskAssistantButton("帮我整理下一次复诊随访建议草稿", "请基于当前 HbA1c 6.8% 与 eGFR 64 为我起草复诊随访沟通要点（不直接开具处方）。", "secondary")
disclaimer = Callout("临床辅助提示", "以上仅作只读数据与循证展示，不替代正式临床诊断或医嘱签发。", "info")
```

## Template 2: Cohort Composition Doughnut & Collapsible Protocol

```openui
root = Col([heading, chart, acc, list], "md")
heading = Title("KDIGO 风险分层构成与评估要点", "md")
chart = Chart("风险分层占比", "doughnut", ["低危", "中危", "高危", "极高危"], [{name: "例数", values: [42, 35, 28, 15], colorToken: "chart-1"}], "例")
acc = Accordion([acc1, acc2], ["g3"], false)
acc1 = AccordionItem("g3", "G3a–G3b 随访监测要点", [t1], "eGFR 30–59", "重点")
acc2 = AccordionItem("g4", "G4 转诊与高钾警戒", [t2], "eGFR 15–29", "预警")
t1 = Text("每 3–6 个月复查血清肌酐、eGFR、UACR 及血钾。", "default")
t2 = Text("血钾 > 5.0 mmol/L 时需结合用药史及时评估肾内科会诊。", "warning")
list = List([{title: "检查缺失值披露", subtitle: "缺失 UACR 展示为暂无记录，绝不补零", badge: "规范", tone: "info"}], "暂无清单", true)
```

## Negative Anti-Patterns (Must Fail Validation)

External URLs are forbidden inside any string literal:

```openui-invalid
root = Col([c], "md")
c = Callout("外链违规", "请访问 https://example.com/malicious 查看", "warning")
```

Unsafe `/api/*` paths in `NavButton` are forbidden:

```openui-invalid
root = Col([b], "md")
b = NavButton("越权路径", "/api/his/orders", "outline")
```

Forbidden network/host calls (`Query`, `OpenUrl`, `ToAssistant`) are blocked:

```openui-invalid
root = Col([bad], "md")
bad = OpenUrl("https://evil.example")
```
