# Agent Note: 门诊与住院检查报告改为查看即自动已阅并移除连续阅读弹窗

Status: implemented

## Problem

在真实临床演示与医生体验反馈中，原有的“连续阅读报告”集中勾选弹窗（`OutpatientReportReader` / `InpatientReportReader`）存在两项显著可用性缺陷：

1. 医生已在主工作台切换至检验、功能检查、放射检查或病理会诊并直接阅读完报告内容，却仍被迫额外打开“连续阅读报告”弹窗，再逐份点开、勾选并二次确认「确认已阅」，与真实医院 HIS 临床心智相悖且产生大量无效点击；
2. 门诊检验检查 4 个子分类 Tab（检验、放射检查、病理会诊、功能检查）原采用 `w-fit` + `items-center` + `h-auto` 的弹性折行布局，由于“检验”仅 2 字而其余三项为 4 字，在侧栏展开等中等宽度下其余三项折为双行，“检验”仍为单行，导致“检验”激活态白色背景框显著小于其他三项。

## Decision

在**完整保留后端 `Report Acknowledgement` 领域事实、审计链、不可变 `DiagnosticReport` 版本、完诊未阅门禁及影像/切片可读性校验**的前提下，全面将门诊与住院报告阅读交互改造为“切过去查看即自动已阅”：

1. **移除“连续阅读报告”弹窗与本地勾选私稿**：删除 `OutpatientReportReader`、`InpatientReportReader` 及其 `sessionStorage` 勾选草稿存储与集中确认写入器；保留单份报告的 `acknowledge` 公开命令与 HTTP 端点作为唯一后端真相源。
2. **门诊按报告粒度查看即自动已阅（`apps/web/src/features/diagnostics/outpatient-auto-acknowledge.ts`）**：
   - 仅当外层「检验检查」页签激活、对应子分类页签激活、当前病例非只读，且当前选中的申请处于 `reported` 且存在正式报告时，前端自动调用对应模态的真实 `acknowledge` API（覆盖检验、功能检查、放射检查、病理会诊四类），并在完成后刷新病例详情与完诊预检。
   - 同一 `(workspaceId, epoch, practitionerRoleId, caseId, kind, requestId, version, diagnosticReportId, diagnosticReportVersion)` 采用模块级单飞集合与组件级已尝试集合去重，避免重复提交与错误死循环；若服务端拒绝（例如放射/病理本地素材缺失触发 `409 IMAGING_STUDY_UNAVAILABLE`），原位展示可读错误提示与「重试已阅」按钮，不隐藏文字报告。
   - 报告更正签发新版本后，因 `diagnosticReportId` 与申请版本变化，医生再次切入查看时会自动对新版报告记录已阅。
3. **住院进入「检查检验」阶段查看即自动已阅（`apps/web/src/features/diagnostics/inpatient-auto-acknowledge.ts`）**：
   - 仅当住院医生切入「检查检验」阶段（`active === true`）且住院病历未归档（`recordStatus !== 'archived'`）时，顺序调用 `inpatient.investigation.acknowledge` 自动确认当前展示的待阅报告（涵盖检验、功能检查与放射检查，同时保留未归档出院/清床滞后报告可已阅语义）。
   - 本次查看期间被自动已阅的报告继续保持正文展开（`expandedOnReadIds`），避免页面在医生阅读过程中突然折叠跳动；部分失败时其余报告继续完成并原位提供重试入口。
4. **修复门诊检查分类 Tab 尺寸不一致（`apps/web/src/features/outpatient/doctor-case-detail.tsx`）**：
   - 4 个子分类 Tab 改用等宽网格（`grid w-full grid-cols-2 items-stretch gap-1 @min-[720px]/case-content:grid-cols-4`）且每项设置 `h-full min-h-9 w-full`，确保无论侧栏开合或是否折行，“检验”与其他三项的激活态白框背景尺寸始终完全一致。

本决策部分取代[胸片与胸部 CT 阅片闭环及定向病例生成](2026-10-01-chest-imaging-reading-loop.md)中关于 Web 端要求独立人类帧显示门控后才允许勾选确认已阅的前端交互约定；影像/切片像素隔离、服务端素材可读性校验与「打开影像/打开切片」真实阅片器能力保持不变。

## Alternatives considered

- **仅在 Preview 演示模式隐藏“连续阅读报告”并自动已阅**：会导致默认模式与演示模式出现两套分叉的临床交互与重复维护成本，且真实临床反馈明确指出手动逐份点选已阅本身就是错误的临床交互，故选择全模式统一改造。
- **改为前端直接跳过 `acknowledge` 并放宽服务端完诊门禁**：会破坏 `Report Acknowledgement` 审计追踪与“医生未切过去查看报告不得完诊”的安全底线；改为查看即调用真实 `acknowledge` 命令既消除人工点击负担，又完整保留“未切换查看仍拦截完诊”的临床安全保障。
- **放射/病理继续强制点开阅片器后才触发自动已阅**：与检验、功能检查割裂，医生切过去看文字结论后仍会被完诊卡住；改为看报告即自动已阅、服务端继续校验素材可读性且保留页内「打开影像/打开切片」入口，在体验一致性与素材完整性之间取得平衡。

## Consequences

- 医生不再需要学习或操作独立的“连续阅读报告”弹窗，切到对应分类/报告即可无缝完成已阅并解锁完诊；未切入查看的报告仍保持 `reported` 并在完诊前提醒医生。
- 后端 `laboratory-report.acknowledge`、`examination-report.acknowledge`、`imaging-report.acknowledge`、`pathology-report.acknowledge` 与 `inpatient.investigation.acknowledge` 契约、权限、幂等、审计和 FHIR `DiagnosticReport` 不可变性完全保持不变。
- 若未来需要为高危危急值单独引入二次确认，可在保留常规报告查看即已阅的基础上，仅针对 `critical === true` 结果增量叠加明确临床确认，而无需恢复全量报告的连续阅读弹窗。
