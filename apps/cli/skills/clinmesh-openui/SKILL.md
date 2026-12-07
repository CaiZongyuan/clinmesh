---
name: clinmesh-openui
description: ClinMesh OpenUI Lang (cm-openui-v2) authoring rules, 28 registered positional-arg components (Tabs, Accordion, Progress, KeyValue, List, EvidenceCard, NavButton, AskAssistantButton, dual-axis/pie/doughnut Chart), strict clinical security guardrails, and verified templates. Read before calling show_openui_widget or embedding openui blocks in /apps.
domain: openui
version: 2
audiences:
  - builtin-agent
  - cli-agent
roles: []
spaces:
  - chat
  - clinical
  - research
  - data
  - apps
cliGroups: []
agentTools:
  - show_openui_widget
  - show_widget
  - create_artifact
  - update_artifact
  - read_artifact
  - load_ui_guidelines
references:
  - path: references/templates.md
    summary: Verified cm-openui-v2 templates (lab trend + tabs, evidence comparison, scenario slider, cross-space navigation) and negative anti-patterns.
---

# ClinMesh OpenUI Lang (`cm-openui-v2`)

Use `show_openui_widget` with `libraryVersion: "cm-openui-v2"` to render compact, interactive, native React clinical views directly inside chat or `/apps` without iframes. Read [已验证 OpenUI v2 模板与反例](references/templates.md) before writing multi-tab, evidence-card, or dual-axis chart widgets.

## 核心语法与位置参数规则

1. **单行赋值与唯一根节点**：每行一条 `id = Expression` 语句，入口必须定义 `root = Col([...], "md")`；严禁在正文中使用 Markdown 代码围栏或 `]]>` 分隔符。
2. **严格位置传参（非命名对象）**：组件参数按注册顺序传参；可选参数靠后可省略，需要传靠后参数时前面可选位传 `null` 或显式值。
3. **局部响应式状态**：用 `$var = 默认值` 定义状态，绑定到 `Select` / `Slider` / `Checkbox` / `Tabs`；`Button` 仅允许 `@Set($var, expr)`、`@Reset($var)` 或 `Action([...])` 修改局部展示态。
4. **允许纯函数**：`@Count`, `@First`, `@Last`, `@Sum`, `@Avg`, `@Min`, `@Max`, `@Sort`, `@Filter`, `@Round`, `@Abs`, `@Floor`, `@Ceil`, `@Each`（禁止嵌套 `@Each`，单程序最多 8 次）。

## 组件白名单（28 个，`cm-openui-v2`）

- **布局与排版（11 个，v1/v2 共用）**：
  - `Col(children, gap?)` · `Row(children, gap?, wrap?)` · `Grid(children, columns?, gap?)` · `Card(title, children, subtitle?)`
  - `Title(text, size?)` · `Text(text, tone?)` · `Caption(text)` · `Badge(label, tone?)` · `Divider(label?)` · `Callout(title, body, tone?)` · `Metric(label, value, unit?, delta?, tone?)`
- **临床数据展示（3 个，v2 增强 Chart）**：
  - `Chart(title, kind, labels, series, unit?, referenceLow?, referenceHigh?, options?)` — `kind` 在 v2 支持 `"line" | "bar" | "pie" | "doughnut"`；`series` 支持 `yAxisId: "y" | "y1"`、`seriesType: "line" | "bar"`；`options` 支持 `{ secondaryUnit, stacked, showReferenceBand, referenceBandLabel }`。
  - `Table(columns, rows, emptyText?)` · `Timeline(items, emptyText?)`
- **局部只读控件（4 个）**：
  - `Select($value, options, label?)` · `Slider($value, min, max, label?, step?, unit?)` · `Checkbox($checked, label)` · `Button(label, action, variant?)`
- **v2 结构化与安全协作组件（10 个，仅 `cm-openui-v2`）**：
  - `Tabs(items, $value?, variant?)` + `TabItem(value, label, children, badge?)`
  - `Accordion(items, defaultOpen?, multiple?)` + `AccordionItem(value, title, children, subtitle?, badge?)`
  - `Progress(label, value, max?, displayValue?, tone?, helperText?)`
  - `KeyValue(items, columns?, compact?)`（`value: null` 自动渲染为「暂无记录」）
  - `List(items, emptyText?, ordered?)`
  - `EvidenceCard(title, source, summary, jurisdiction?, evidenceLevel?, pico?, locator?, firewallTag?)`（自动展示探索性科研防火墙提示）
  - `NavButton(label, path, variant?)`（仅允许站内白名单路径如 `/data`、`/research`、`/apps/app-builtin-cardiorenal-evidence-hub`、`/consultation`、`/settings`）
  - `AskAssistantButton(label, prompt, variant?)`（**仅预填输入框待医生审阅**，绝不自动提交任何写操作，单程序两类安全动作按钮合计上限 8 个，`prompt <= 400` 字）

## 临床安全与真实性红线

- **禁止清单**：严禁 `Query`、`Mutation`、`@Run`、`@OpenUrl`、`@ToAssistant`、`HtmlView`、`Iframe`、`Script`、`Image`、`Link`、未注册组件、外部 `http(s)://` URL、`javascript:` URI、HTML 标签及内联事件处理器。
- **数据真实性**：严禁编造缺失数值（缺失传 `null`）；保留单位、参考区间、时间与 `sources` 出处；情景推演附 `Callout(..., "warning")` 标明“情景假设，非正式医嘱”。
- **编译失败自愈**：若 `show_openui_widget` 返回校验错误，按返回的 `line`、`argIndex`、`expectedSignature` 与 `suggestion` 精准修正后重试。
