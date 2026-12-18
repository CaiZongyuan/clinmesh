# Agent Note: 住院医生病区全景监护、Chart.js 多轨遥测与双页签 AI 查房副驾驶

Status: implemented

## Problem

1. 既有住院医生工作台进入后仅展示“从队列选择患者”的空壳占位页，缺乏病区级床位实时风险扫读与查房优先级视图，Preview 模式下心内一病区亦仅预置 1 名患者，难以体现真实病房分层监护与查房体验。
2. 原「照料与监测」页面的静态 SVG 折线图无法交互悬停、缺少血压浮条/出入量柱线/血糖达标带及临床标准 6 时点三测单，且因后端手术事件解析漏读 `coding.display` 与同时间戳排序冲突，导致事件标签退化为通用“手术/介入操作”并严重重叠；同时住院医生在「诊断医嘱」页仍遗留重复的折叠式「护理生命体征」录入表。
3. 住院医生右侧临床助手此前仅为单对话视图，未与在床生命体征、MEWS、24h 出入量、异常检验及护理 SBAR 上报建立实时联动，医生无法一键归因异常指标、集中核查确定性安全红线或在右侧原位采纳查房回应草稿。

## Decision

围绕“病区全景 → 单床多维监测 → 临床闭环 → AI 查房副驾驶”链路实施端到端升级（对应 Issue `#1030`–`#1034` 及 `#1061`）：

1. **后端监测契约修复、病区汇总只读接口与分层演示病区（`#1031`）**：
   - 修复 `apps/server/src/modules/inpatient/application/inpatient-monitoring.ts` 中 `procedureDisplaySchema` 优先解析 `coding.display`、`clinicalEvents` 按时间戳排序，以及 `inpatient-monitoring-repository.ts` 中全部监测查询改为 `ORDER BY julianday(recorded_at) ASC`，消除跨时区/UTC 字符串字典序错排。
   - 在 `packages/contracts/src/inpatient-monitoring.ts` 新增 `inpatientWardMonitoringOverviewSchema`，于 `hisOperationCatalog` 注册只读操作 `inpatient.ward-monitoring.read`（`GET /api/his/v1/inpatient/ward-monitoring`，CLI `clinmesh inpatient monitoring ward --ward-id ward-general`，同步更新 `apps/cli/skills/clinmesh-inpatient/SKILL.md`、漂移测试及 `agent-his-tools.ts` 输出压缩），聚合全病区床位最新体征、MEWS、24h 净平衡、护理上报、围术期待决策与风险分层。
   - 在 `preview-demo-service.ts` 复用既有心肾专病 authored cases 预置心内一病区 3 位分层在床患者（1 床周秀兰待同台 PCI+窦缓、2 床赵德明高危 MEWS 4+少尿超负荷+CKD3b、3 床林建国术后平稳待评估出院）并保留 4 床空床承接门诊绿色通道转诊，同时通过虚拟时钟推进错峰生成真实多班次体征、MAR 给药、基线检验、心电图/心超与造影事件。
2. **病区床位全景监护板与单床临床流程清晰化（`#1032`）**：
   - 新增 `apps/web/src/features/inpatient/inpatient-ward-board.tsx` 作为住院医生默认全宽主页（未选患者前自动隐藏左侧队列与顶部空心流程条，彻底消除左中重复）；进入单床后自动展开 `inpatient-doctor-patient-list.tsx`（与病区板共享 `inpatient-queue-sort.ts` 五维排序），并通过单床患者头部的 `← 病区` 按钮与全局顶栏 `住院工作台 /` 面包屑双向返回病区全景板。
   - 在 `inpatient-patient-workspace.tsx` 精简单床顶部与页签结构：移除与主 Tab 重复的 6 步彩色进度胶囊和医生站页签内岗位流转教学栏（保留护理/收费/药房/医保岗位的流转提示，DRG 面板在无流转栏时自动降级展示行内更新时间与重新计算按钮），在 `workspace-card-layout.tsx` 将页签分组标题行改为单行轻竖线分隔，保留待办角标、状态色点与悬浮明细 `pendingTooltip`；对 `inpatient-doctor` 隐藏「诊断医嘱」内重复的护理体征表单（保留 `ward-nurse` 原有入口不回退）。
3. **Chart.js 语义 Token 多轨监测、标准三测单与专科结果聚合（`#1033`）**：
   - 新增 `inpatient-chart-theme.ts` 运行时解析语义 CSS 变量为 RGBA 并监听主题与暗黑模式切换，彻底杜绝组件内硬编码十六进制色值。
   - 使用 `chart.js` 重构 `inpatient-monitoring-chart.tsx`，实现双轴体温+心率+收缩/舒张压浮条、SpO₂/呼吸（94% 警戒线）、MEWS 阶梯趋势与五维得分拆解、按时刻正序流式排列的临床事件与用药执行时间轴、可打印 6 时点（`02/06/10/14/18/22`）「标准三测单」、24h 出入量柱线图与 POCT 血糖达标带图。
   - 新增 `inpatient-monitoring-specialty.tsx` 聚合关键检验参考区间微标尺、心电图/心超/冠脉造影结构化结论与 6 项确定性临床风险评分；于 SBAR 交班流提供一键 `查房已阅并回应` 调用真实 `inpatient.daily-care.record`（`entryKind: 'doctor-round'`）。
4. **AI 全病区巡检雷达与住院右侧双页签副驾驶（`#1034`）**：
   - 新增纯客户端视图与一次性动作桥接 `apps/web/src/shell/inpatient-copilot-bridge.ts`（仅存客户端选中床位、写锁态、已采纳/忽略 UI 标记与一次性唤起/动作指令，按工作区/Epoch/岗位签名自动重置，**绝不在 Zustand 中镜像服务端 payload**），并由 `apps/web/src/features/assistant/inpatient-copilot-data.ts` 经 `useCachedQueryData` 直接订阅 TanStack Query 缓存派生实时床旁快照（覆盖 `ckd-epi-2021-egfr` 评分与本院检验目录血钾/肌酐编码），严格保持 `features/inpatient` 与 `features/assistant` 零直接导入。
   - 病区主区（`inpatient-ward-board.tsx`）仅保留 KPI 概览与多密度在床视图，避免与右侧建议栏信息重合，同时面向 30–60 床真实公立医院病区提供 `详卡 | 紧凑 | 表格` 三态视图切换（含可排序监护表、床号/姓名/诊断快速搜索及底部单行空床收拢条）；右侧「智能建议」病区模式按风险分层展示全病区查房优先级（顶部 `全部 / 高危 / 护理升级 / 待决策 / 拟出院` 计数胶囊、去重只保留结论与动作、高危置顶展开、待决策/升级紧凑双行扫读、平稳待出院默认折叠为单行汇总条且同分组超 5 床自动 Top-5 折叠）并原位流式归纳「AI 全病区查房巡检简报」。同时在监测异常体征、24h 出入量异常与异常检验微标尺保留行内 `✦ AI 归因 / 解读` 按钮，点击后自动展开右侧抽屉并待接诊上下文绑定一致后再发送带客观数据的精准提问。
   - 扩展 `ClinicianAssistantSidebar` 为住院医生开放「智能建议 | AI 助手」双页签，新增 `inpatient-suggestions-model.ts` 与 `inpatient-suggestions-pane.tsx`，顶部原位承接 `ClinicianApprovalCard`（严守 `data-agent-confirm` 高危审批门禁），中部确定性展示窦缓 β 阻滞剂拦截、低氧、少尿超负荷、CKD 3b+ 与高钾红线，并提供一键采纳查房 SBAR 回应建议（调用真实 `inpatient.daily-care.record` 并在服务端成功提交后才标记已采纳并实时对账为「已写入查房 ✓」）。
5. **跨天/多周趋势无截断、复用共享日期选择器闭环与声明式可插拔轨道引擎（`#1061`）**：
   - 在 `@clinmesh/ui/components/date-picker`（基于 `@ui-sdk/react/date-picker`）补齐 Portal 容器支持并新增共享 `DateRangePickerField`（原生 `mode="range"` + `DatePickerPreset` + `DatePickerClear`），同步在组件工作坊补齐可视示例。
   - `inpatient-monitoring.tsx` 顶栏直接复用 `DateRangePickerField` 承接「今日 / 近 3 天 / 近 7 天 / 全部住院日」预设、自定义起止区间与连点单日筛选；四个监测录入弹窗（`inpatient-monitoring-dialogs.tsx`）统一复用 `DatePickerField` + 时刻输入（按上海时区 `+08:00` 透传 `measuredAt` / `recordedAt`，日历原生限制 30 天内补录并自动推断班次），移除所有散装日期下拉框与浏览器原生 `datetime-local` 控件。
   - 移除 `InpatientFluidIoChart`（原 `.slice(-5)`）与 `InpatientGlucoseChart`（原 `.slice(-10)`）硬截断，将 `InpatientThreeTestSheet` 升级为标准 **7 日/页** 跨周翻页三测单，并将选中时点切换器由无限平铺按钮改为紧凑步进器（`‹ 第 k / N 次 ›` + `最新`）。
   - 新增声明式监测轨道注册表 `apps/web/src/features/inpatient/inpatient-monitoring-track-registry.ts`（4 基础轨 + 4 `when-present` 专科扩展轨：`pain-nrs` 疼痛 NRS、`fluid-io` 24h 出入量、`poct-glucose` 床旁血糖、`key-labs` 关键检验纵向曲线；动态 `events / medications / investigations` 三类时间轴通道隐藏空行），通过 `MonitoringTracksPopover`（`轨道显示 (m/n)` + 本机持久化偏好 Store `useMonitoringTrackPrefsStore` + `恢复默认`）自由启停；多轨区已呈现出入量或血糖曲线时，下方明细卡自动隐藏重复图表。
   - 在 `preview-demo-service.ts` 将 2 床赵德明充实为 7 天连续演变轨迹（`08-19` → `08-25`：12 组多班次体征由 MEWS 0 演进至 MEWS 4、7 日出入量由 `-50 mL` 演进至 `+1570 mL` 伴少尿 380 mL、7 日床旁血糖与 3 条分级照料/升级记录，并在次日 12:00 经真实检验命令复查肾功/电解质形成纵向复查点），其余床位与门诊日期保持零改动。

## Alternatives considered

1. **在后端新建住院 AI 建议独立数据表**：被否决。住院查房建议与红线直接由实时 FHIR/监测聚合事实确定性推演，真实落库操作统一复用既有 `inpatient.daily-care.record` 等受控 Command 模块，不新增冗余表结构与状态机副本。
2. **保留手写静态 SVG 扩展图表**：被否决。手写 SVG 在血压浮条、多轴交互 tooltip、事件防重叠布局及 6 套主题/暗黑切换上维护成本高，而仓内已引入 `chart.js`，通过语义 Token 主题桥接即可获得专业临床交互体验且零额外依赖膨胀。
3. **让 `features/inpatient` 直接调用 `features/assistant` 组件展开侧栏**：被否决。违反前端包边界单向依赖铁律（`pnpm verify:boundaries` 拦截），通过 `apps/web/src/shell/inpatient-copilot-bridge.ts` 解耦符合既定壳层桥接模式。

## Consequences

- **正向收益**：住院医生首次获得“病区全景雷达 → 单床多轨可视化与三测单 → 检验/专科/评分聚合 → 右侧双页签安全红线与一键查房闭环”的完整临床工作流；同时为 Agent 暴露了标准只读病区监护能力 `inpatient.ward-monitoring.read`。
- **维护约束**：
  - 凡修改 `inpatientMonitoringBundleSchema` 或 `inpatientWardMonitoringOverviewSchema` 字段时，需同步检查 `inpatient-ward-board.tsx`、`inpatient-suggestions-model.ts`、`inpatient-copilot-bridge.ts` 与 `agent-his-tools.ts` 压缩器。
  - 凡调整 `ClinicianAssistantSidebar` 双页签逻辑时，须保持门诊自动伴随建议开关与暂停条仅对 `outpatient-doctor` 生效，避免误在 `inpatient-doctor` 渲染门诊专用提示栏。
