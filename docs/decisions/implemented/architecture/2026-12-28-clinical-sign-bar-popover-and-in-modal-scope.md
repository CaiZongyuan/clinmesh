# Agent Note: 底部签批栏分段浮层与核对弹窗内依赖感知范围调整

Status: implemented

## Problem

门诊与住院共用的底部 `ClinicalSignBar` 原先采用平铺展开式分组勾选抽屉与堆叠在底栏上方的 `restoredIssues` 裸列表：多组待签或退回刷新时底栏高度剧烈跳动并遮挡病历／处方正文，且门诊三栏并排在 `1280px` 视口下中栏较窄，极易折行撑高。同时，当核对弹窗出现某一组硬拦截（例如某味处方药品过敏或主诊断尚未确认）时，医生此前必须关闭弹窗、返回底栏手工剔除拦截项后再重新点击签批，并且容易在剔除前置病历／主诊断时误留依赖前置的检验或处方分组，或因并发重演与中途取消引入状态竞态。需求范围见[底部签批栏 A+C 融合交互重构（Issue #1125）](https://github.com/CaiZongyuan/clinmesh/issues/1125)。

## Decision

1. **恒定单行分段操作与向上锚定浮层**：多组待签时右下角呈现紧邻主按钮的分段按钮组 `[ M/N 项 ▾ | 主签批按钮 ]`（仅 1 组时自动隐去范围触发器），范围选择、单组历史问题与「待批准 N」统一使用 `@clinmesh/ui/components/popover` 向上浮层承载并由单一 `openPopover` 状态互斥管理（切换浮层时透传 `finalFocus="none"` 防止焦点的失焦回调误关目标浮层）。刷新或退回后恢复的预演阻塞收敛为左下角紧凑状态胶囊；`.clinmesh-card-main` 在 `36rem` 与 `44rem` 容器断点启用三列网格布局，保持桌面三栏下底栏恒定单行不撑高。
2. **弹窗内依赖感知范围调整与原地重演（`sign-bar-model.ts`）**：核对弹窗顶部提供「本次签批范围」胶囊条，并在存在阻塞项时提供全 4 分区「前往修改 →」、单组「移出本次签批」与一键「跳过拦截」动作：
   - 勾选检验／处方等依赖医嘱组且前置病历或主诊断尚未签批时，`resolveModalScopeToggle` 自动补选前置草稿组；取消勾选前置组时同步移出依赖它的医嘱组，并展示明确提示。
   - 点击「跳过拦截」时，`computeSafeSubsetAfterSkippingBlocked` 计算剔除阻塞组及其失依下游组后的安全子集，在弹窗原地保持打开状态（`keepingModalForRecheck` 防闪烁）重新调用服务端 `/preview-sign` 生成新 `payloadDigest`。
   - **重演失败、取消与人工确认边界**：通过 `previewSeqRef` 序列号守卫拦截并发或中途取消（点击「返回修改」／关闭弹窗）后的过期回包；新范围 `unselectedIds` 仅在新一轮预演成功后才提交落入本地选中态，重演失败时保留原范围并在弹窗内原位报错；任何范围调整或跳过拦截刷新预演后绝不自动签批，仍强制要求医生本人核对新摘要并点击带 `data-agent-confirm` 的确认按钮。
3. **首屏冷启动体积隔离（`clinical-sign-review-dialog.tsx`）**：将仅在点击签批后出现的核对弹窗（含 A4 病历核对纸张、溯源栏、放行原因选择器）拆分为独立懒加载模块 `ClinicalSignReviewDialog`，在医生触发 `/preview-sign` 时并行预取，使门诊工作台冷启动 JS 体积严格保持在 `staff-entry-budget`（`< 2 MB`）门禁内。

## Alternatives considered

- **在底栏下方继续展开静态勾选面板或抽屉**：会推高或挤占中栏滚动视口，在 `1280px` 三栏桌面与移动端造成正文遮挡；改用向上浮层后零布局抖动。
- **跳过拦截时直接在客户端沿用旧预演结果剔除拦截组并立即提交 `/sign`**：会破坏 `payloadDigest` 与服务端全量前置／联用安全重算一致性，也违背人类医生逐次确认签批内容的临床责任边界；改为强制重走服务端 `/preview-sign` 并等待医生手动点击签批。
- **把核对弹窗留在 `clinical-sign-bar.tsx` 主入口同步打包**：会令 `/consultation` 冷启动包体突破 2 MB 预算；拆为按需加载的独立弹窗模块既不影响交互时延（与预演请求并行加载），又为后续多张处方交互留出首屏预算余量。

## Consequences

- 门诊与住院底栏在各种待签组合与阻塞恢复状态下保持单行紧凑，医生可在核对弹窗内一次完成“定位修改”或“跳过拦截 → 原地重演 → 人工确认签署”闭环。
- 涉及底栏测试（`clinical-proposal.test.tsx`、`inpatient-single-track.test.tsx`、`inpatient-order-batch.test.tsx`、`clinical-document-a4-paper.spec.ts`、`outpatient-single-track-changeset.spec.ts`、`staff-entry.spec.ts`）须同步断言新的分段范围按钮、紧凑拦截胶囊与统一「前往修改 →」定位入口，并受 `staff-entry-budget` 持续门禁保护。
