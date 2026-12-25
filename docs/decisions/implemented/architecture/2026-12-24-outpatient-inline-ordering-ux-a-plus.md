# Agent Note: 门诊诊断、检验检查与处方页内方案 A+ 可变表格开单

Status: implemented

## Problem

门诊医生工作台中间区域的「诊断」「检验」「处方」三个高频开单页签原先全部依赖厚重的两栏模态选择弹窗（`DiagnosisComposerDialog`、`LaboratoryComposerDialog`、`ImagingComposerDialog`、`MedicationComposerDialog`）以及功能检查页独立垂直表单完成新增与参数修改。医生在真实接诊中需要频繁在左侧目录与右侧表单、弹窗与页面背景间往返切换：新增一条诊断或一味常用药需多次点击与关闭弹窗，改剂量／频次／疗程或诊断状态需再次弹窗，检验、功能检查与放射检查也需在子页签间反复切屏，严重打断单屏连续临床思考。

同时，低频、重浏览或高风险不可逆交互（连续报告与阅片阅读、病理会诊、药品说明书、诊断证据原件预览、清空草稿／撤回用药结论／统一签批确认）仍需要独立视觉聚焦边界，不能盲目内联化。需求范围见 [Issue #1111](https://github.com/CaiZongyuan/clinmesh/issues/1111)（及拆分子单 #1112–#1116）。

## Decision

在保持零数据库 DDL 迁移、`ClinicalChangeset` 单轨待签批写意图协议与住院工作台完全不变的前提下（仅向后兼容扩展诊断修改历史只读投影、门诊检验 5 项默认适应证发布策略 `clinmesh-laboratory-defaults-v5` 与建议默认 `clinical-evaluation` 回退），将门诊诊断、检验／功能检查／放射检查与处方重构为统一的**方案 A+（融合增强可变表格）**页内交互，并明确保留低频／高风险弹窗边界：

1. **共享静默可变表格原语（[`inline-order-grid.tsx`](../../../../apps/web/src/features/outpatient/inline-order-grid.tsx) 与 [`inline-order-search.ts`](../../../../apps/web/src/features/outpatient/inline-order-search.ts)）**：
   - 提供 `InlineOrderGridFrame`（含 `quickStrip` 与内嵌 `feedbackStrip` 槽位）、`InlineOrderGridQuickStrip`（统一承载「组套模板胶囊 │ 单品高频 1 秒补选」，快捷芯片折至 ≥2 行时自动收为单行并在右侧展示「展开 +N ▾／收起 ▴」，对折叠项设 `aria-hidden` 与 `tabIndex=-1`）、`InlineOrderEstimatedTotal`（纯粗体无边框预估合计避免可点击误导）、`InlineCellPillPopover`（语义参数胶囊微弹层）与 `InlineCatalogAddRow`（表尾柔化占位提示联想输入，基于 Portal 脱离表格滚动裁切，支持拼音首字母／中文／ICD-10／编码前端瞬时匹配、`↑↓ / Enter / Esc`、失焦后 `Esc` 关闭、全局 `/` 快捷聚焦、可选顶部动作 `topAction` 与只读目录重试）。
   - 门诊专病组套取消表外独立「套用组套」展开／收起灰框（[`order-set-selector.tsx`](../../../../apps/web/src/features/pharmacy/order-set-selector.tsx) 抽出共享 `useOrderSetApplier`、`OrderSetQuickChips` 与 `OrderSetFeedbackBanner`），直接作为模板胶囊内嵌于检验检查与处方页表尾快加条首位：≤3 个模板直出一键预筛胶囊，>3 个模板自动保留前 2 个并将余项收进点选即关轻弹层，套用后仅在表底内嵌 1 条可关闭的预筛回执条（展示加入数与禁忌剔除／待核实原因），住院两栏弹窗继续使用 `OrderSetSelectorBar`。
   - 所有变更态写操作与组套套用控件保持 `agentResponsibility`／`data-agent-responsibility` 标记，读目录重试按钮保持不加责任锁，延续助手可重读目录但不得代签／代改医嘱的责任契约。
2. **诊断页内可变表格与 1030 诊断修改历史（[`diagnosis-page.tsx`](../../../../apps/web/src/features/outpatient/diagnosis-page.tsx)、[`diagnosis-history.tsx`](../../../../apps/web/src/features/outpatient/diagnosis-history.tsx)）**：
   - 保留双角色（主诊断／次诊断，非排除次诊断一键升主）与四态独立状态（疑似/待查、初步诊断、确诊、已排除；禁止主诊断设为已排除，见 [门诊诊断双角色四态决策](2026-12-22-outpatient-diagnosis-two-role-four-status-ui.md)），改为静默行内编辑：状态胶囊微弹层、行内依据微弹层（预览继续复用 `DiagnosisEvidenceLinks`）、静默行内备注输入框及表尾联想＋可折叠高频芯片直加；已签批诊断表将主诊断「核实」置于末尾独立右对齐「操作」列，点击「核实」或处方门禁「去确认诊断」直接带入草稿并展开行内状态微弹层。
   - 零 DDL 迁移对齐 1030 诊断修改历史：[`packages/contracts/src/his.ts`](../../../../packages/contracts/src/his.ts) 向后兼容新增可选 `confirmedByDisplay`、`diagnosis.history` 与 `completedCase.diagnosisHistory`，服务端读取全量 `diagnosis_confirmation` 修订链并对历史被取代修订经 `fhir.vread(..., '1')` 还原当时快照，前端提供 `DiagnosisHistory` 弹窗接入诊断页、已完诊病例与多修订业务时间线。
3. **检验检查跨类聚合开单、默认 5 项适应证与报告分类查看（[`outpatient-unified-investigation-panel.tsx`](../../../../apps/web/src/features/outpatient/outpatient-unified-investigation-panel.tsx)、[`outpatient-inline-investigation-grid.tsx`](../../../../apps/web/src/features/outpatient/outpatient-inline-investigation-grid.tsx)、[`investigation-overview.tsx`](../../../../apps/web/src/features/outpatient/investigation-overview.tsx)）**：
   - 门诊「检验」页签开单阶段去掉冗余的顶部分类子页签与高占屏高频勾选板（`HighFrequencyInvestigationMatrix`），与诊断、处方统一收敛为「首屏直见可变表格 → 末行 `/` 跨类直搜 → 表尾常驻可折叠高频补加胶囊（带管帽色点，自动排除已入表、AI 建议行与专病排雷项）」；表头右上角置带边框「图标 + 清空」按钮（保留 `aria-label="清空待签批"`），底栏复用 `@clinmesh/core/laboratory-specimen-container` 聚类展示锁定采血管管帽色点（`.clinmesh-specimen-cap`）与执行科室汇总，移除冗余「待签 N 项 ·」并以纯粗体无边框突出预估合计；适应证与检查指征采用静默行内输入框＋快捷短语微弹层并保留 `>= 2` 字校验与 `PendingIndicationLine` 缺项提示，目录异步就绪前禁止闪烁 `hospital-laboratory-service-*` 等内部编码。
   - 医院默认检验发布策略（[`laboratory-service-publisher.ts`](../../../../apps/server/src/modules/hospital-catalog/application/laboratory-service-publisher.ts)）升级至 `clinmesh-laboratory-defaults-v5`，将门诊默认 `allowedIndicationCodes` 扩展为 5 项清晰临床适应证（`clinical-evaluation`、`acute-rule-out`、`follow-up-recheck`、`medication-safety-monitoring`、`infection-screening`，保留 `fever`、`postoperative-monitoring` 兼容标签映射），首项默认为「临床评估」；AI 建议绑定（[`outpatient-advice-generator.ts`](../../../../apps/server/src/modules/cds/application/outpatient-advice-generator.ts)）与建议卡片手选检验（[`advice-candidates.tsx`](../../../../apps/web/src/features/outpatient/advice-candidates.tsx)）在选定检验 `optionId` 且允许 `clinical-evaluation` 时自动默认回退为 `clinical-evaluation`。
   - 病理会诊由表头工具栏按钮直达独立 `PathologyComposerDialog` 弹窗，存在待签或建议病理项时在表格下方呈现轻量「待签批病理会诊」区块；无问诊旧病例继续回落至单类 `LaboratoryPage`。
   - 类别筛选职责后移至查看报告与已开具阶段：`InvestigationOverview` 与 `InvestigationRequestWorkspace` 在存在多类报告／申请时按当前病例实际存在的类别提供「全部／检验／功能检查／放射检查／病理会诊」轻量筛选胶囊。
4. **处方 `Rp` 单列可变表格、自然语言速记直入与 1030 处方历史（[`prescription-page.tsx`](../../../../apps/web/src/features/outpatient/prescription-page.tsx)、[`prescription-inline-cells.tsx`](../../../../apps/web/src/features/outpatient/prescription-inline-cells.tsx)、[`prescription-shorthand.ts`](../../../../apps/web/src/features/outpatient/prescription-shorthand.ts)、[`prescription-history.tsx`](../../../../apps/web/src/features/outpatient/prescription-history.tsx)）**：
   - 处方卡抬头提供临床 `Rp` 标识、`N / 8` 计数、本院药房／国家参考目录分段切换及跨源严格分轨锁定（延续 [外延处方分轨决策](2026-11-05-outpatient-external-prescription-split.md)）。
   - 每行以静默微弹层编辑单次剂量、频次、途径、疗程与参考目录包装规格；数量使用 `@clinmesh/ui` `NumberInput` 步进器（离散允许量自动吸附，安全规则药与参考药支持连续范围），改剂量／频次／疗程时按方案自动联动算量，手动改量后展示 `↺` 一键恢复自动算量；行内给药说明保留起始 `expectedRev` 捕获与 `409` 并发修订冲突核对重试，不覆盖其他标签页并发改量。
   - 表尾检索支持确定性自然语言速记解析（如 `美托洛尔 47.5mg qd 28天`），命中本院目录且通过剂量／频次／疗程／数量／联用安全校验时于联想首位呈现「速记直入」一键入表；存在撤回或多次开方／无需用药记录时下方以 `PrescriptionHistory` 有序折叠卡片留痕展示当前生效与历史明细（单张生效处方不重复展示）。
5. **右侧诊疗建议四卡「有更新」交互消退联调（[`advice-cards.tsx`](../../../../apps/web/src/features/outpatient/advice-cards.tsx)）**：
   - 中栏 A+ 高频页内开单与状态微调触发右栏建议刷新后，右侧四卡 `● 有更新` / `● 新增` 徽标由常驻改为按版本记录的交互消退模式（折叠卡片持续保留至展开、展开卡片停留 5.6s→6.0s 自动淡出、点击卡片正文或收起立消、右栏隐藏或切至助手对话暂停计时），兼顾变更感知与低噪阅读。
6. **显式保留的弹窗／抽屉边界与旧代码清理**：
   - 本决策部分取代[跨岗位共用卡片工作台与两栏开具器决策](2026-10-30-workspace-card-composition.md)第 3–4 节中门诊高频两栏模态开具与非病理检查分类 `keepMounted` 约定。
   - 保留 `OutpatientReportReader`、`PathologyComposerDialog`、`MedicationPackageInsertSheet`、`DiagnosisEvidenceLinks`、外院资料／诊疗回顾／完诊清单及各类 `AlertDialog`（清空草稿、撤回处方／无需用药、统一签批核对）。
   - 移除不再使用的门诊旧双栏弹窗组件（`DiagnosisComposerDialog`、`MedicationComposerDialog`、`DiagnosisCatalogPicker`、`LaboratoryCatalogPicker`、`MedicationCatalogPicker`），将 [`catalog-picker-dialogs.tsx`](../../../../apps/web/src/features/outpatient/catalog-picker-dialogs.tsx) 瘦身为共用类型与说明书目标辅助模块以维持 `@staff-entry-budget` 代码分割与既有模块引用；住院工作台与病理会诊继续使用 [`order-composer-layout.tsx`](../../../../apps/web/src/shell/order-composer-layout.tsx)。

## Alternatives considered

- **方案 C（页内左右双栏常驻目录＋待签清单）**：将原弹窗直接铺平为中栏内嵌左右分栏。但在三栏门诊工作台（左候诊队列＋中患者主卡＋右临床助手）内再拆分两栏会严重挤压表格列宽并割裂视觉动线，且医生明确反馈双栏复杂、不希望引入，故否决。
- **保留检验页高频勾选板（`HighFrequencyInvestigationMatrix`）与顶部 5 个开单子页签**：实机 `1440×900` 验收表明高频勾选板占用约 250px 首屏高度并把核心待签表格顶出首屏，且与组套、表尾快捷胶囊、末行跨类直搜高度重叠；同时开单已跨类聚合，顶部再留 5 个开单子页签反而造成层级冗余而报告阶段却缺少分类筛选，故改用方案 1 直接移除勾选板与开单子页签、常驻表尾高频胶囊并将分类筛选移至报告／已开具区。
- **在门诊页外保留可折叠「套用组套」按钮与展开／收起下拉灰框**：组套本质是预筛后的固定开单模板，在门诊每页仅有 1–3 套常见模板的场景下，先点开表外整行大按钮、再选下拉并点套用、最后再手动收起造成明显多步摩擦；改用表尾快加条内嵌一键模板胶囊（>3 套自动进点即关轻弹层）＋表内可关闭预筛回执条，既消除展开／收起负担，又避免处方表头在 1280px 中栏折行拥挤。
- **保留原有模态弹窗仅追加行内快捷按钮（双入口并存）**：会同时维护两套状态编排与目录组件，增加认知负担与测试维护成本，且难以彻底消除弹窗打断感，故改为页内单轨直录并清理旧门诊弹窗。
- **完全取消所有弹窗（将病理会诊、报告阅读器与说明书全部内联）**：病理会诊涉及既往手术标本关联与低频强校验，连续报告阅读器涉及影像／病理阅片与同诊次查看留痕，说明书内容长，强制内联会挤占高密度开单视口，故保留独立弹窗／抽屉边界。

## Consequences

- 门诊诊断、检验检查与处方日常新增与改参均可在一屏单列可变表格内连续完成，无需反复开关双栏弹窗，同时保留全部 `ClinicalChangeset` 单轨签批、门禁跳转、专病组套风险提示、适应证拦截定位与多标签页并发安全保护。
- 门诊检验检查开单区彻底收敛为单列聚合可变表格、常驻表尾高频补加胶囊与表头病理会诊弹窗入口，与诊断、处方三页交互骨架 100% 统一，首屏释放约 250px 空间；查看报告与已开具阶段按当前病例实际存在的类别提供轻量分类筛选。
- 依赖旧门诊模态弹窗选择器的前端单元与 Playwright 端到端测试已同步迁移至方案 A+ 页内交互；住院工作台及病理会诊的双栏弹窗路径不受影响。
