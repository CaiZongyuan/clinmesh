# Agent Note: 指南原文抽屉原 PDF 物理页直渲与文本降级兜底

Status: implemented

## Problem

门诊医生在右侧「指南原文」抽屉中核对双栏期刊 PDF 循证指南时，纯文本提取与启发式表格重排难以还原原始双栏排版、合并单元格推荐表格及表注边界，容易出现表后正文被误吸入表格或推荐分级错位；同时，部分本地环境或纯文本来源并未缓存原始 PDF 文件，需要无损降级且严格守住 Zone 2 资产安全与智能体零像素/零 PDF 字节流边界。

## Decision

1. **契约与人类专属隔离**：在 `packages/contracts/src/guideline-topics.ts` 导出共享 `guidelineSourceIdSchema` 并在 `guidelineTopicEvidenceSchema` 扩展 `pdfAvailable: z.boolean().default(false)`、可选正整数 `pageNumber` 与可选 `sourceId`（向后兼容历史数据与单测；住院专题暂不提供原件 PDF 端点，保持 `pdfAvailable: false`）；在 `packages/contracts/src/his-operations.ts` 的 `excludedHisRoutes` 中登记 `GET /api/his/v1/doctor/cases/:caseId/guideline-sources/:sourceId/pdf`（`ownerModule: 'cds'`），确保该二进制通道永不投影为 Agent 工具、永不进入 CLI、永不可授予 Agent Grant。
2. **Zone 2 受控只读原件 PDF 通道**：`apps/server/src/infrastructure/guidelines/guideline-pdf-store.ts`（纯异步实现，避免事件循环同步大文件阻塞，按全部候选顺序验证避免靠前损坏文件遮蔽后续合法原件）与 `cds` 模块提供只读 PDF 读取服务，强制校验人类门诊病例责任医生身份（非责任岗位与任何智能体令牌返回 `403 ROLE_NOT_ALLOWED`）及当前患者人群隔离（`matchesGuidelineLineagePopulation`），仅按已核验指南库元数据 `sourceId` 从本机 Zone 2 受控目录（`.data/guidelines/` 缓存、本地原件或已解包 Guideline Release 清单）逐段异步 `lstat` 拒绝符号链接、硬链接（`nlink !== 1`）与路径穿越，并实时复核 `%PDF-` 魔数与 SHA-256 哈希；缺失、人群不匹配、非 PDF 来源或校验失败一律 fail-closed 返回 `404` 且绝不泄露本机绝对路径。响应固定附带 `Content-Type: application/pdf`、`Content-Disposition: inline`、`Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff` 与只读审计事件。
3. **前端 `apiGetBinary` + `Blob URL` 三态切换与安全卸载**：`apps/web/src/features/outpatient/advice-specialty-drawer.tsx` 的 `OutpatientGuidelineSheet` 在 `pdfAvailable === true` 且具备 `sourceId` 时提供「原件版面（第 N 页）」「文本摘录」「原始提取文本」三态切换（宽屏默认直入原件物理页预览）；复用 `external-documents.tsx` 的安全读取模式，通过 `apiGetBinary` 携带会话 Cookie 与 `X-ClinMesh-Practitioner-Role` 请求头拉取原件二进制并生成临时 `Blob URL#page=<N>` 交由受控 `iframe`（`referrerPolicy="no-referrer"`、`data-agent-hidden=""`）随抽屉宽度自适应缩放；切换专题、切回文本或关闭抽屉时立即中止在途请求、`URL.revokeObjectURL` 释放并彻底卸载 `iframe`，拉取失败时展示明确提示与一键回退文本视图。同时收紧 `parseGuidelinePassageBlocks` 在表注（`注：`）与表后多句正文处的退表规则，`pdfAvailable === false` 时隐藏原件按钮并优雅降级为文本摘录与原始提取文本对照。

## Alternatives considered

- **在前端引入 `pdfjs-dist` Canvas 渲染器**：虽可自定义页码工具栏，但会显著增大 `/consultation` 入口或懒加载 chunk 体积并引入额外 worker 配置与内存管理复杂度；浏览器原生受控 `iframe` 直渲配合 `#page=<N>` 零额外包体积增量，满足 `@staff-entry-budget < 2,000,000 B` 且天然支持缩放与打印。
- **将 PDF 端点放入 `hisOperationCatalog` 并仅标注 `identities: ['human']`**：仍会暴露于 CLI 命令树与操作发现面，违背「CLI 与 Agent 永不读取 PDF 字节流或像素」的红线；沿用影像像素块与病理瓦片先例归入 `excludedHisRoutes` 更严格且一致。
- **仅靠启发式文本重排完全替代原件**：期刊 PDF 复杂跨栏表格与脚注存在固有提取歧义，无法替代原件物理页核对，因此采用「原件直渲为主、收紧文本重排与原始提取文本为兜底」的双轨策略。

## Consequences

- 医生在具备本地 Zone 2 指南原件 PDF 时可直接对照物理原页并同步查看患者客观指标、缺项与适用局限，无需离开门诊工作台。
- 在无本地 PDF 原件或纯文本指南场景下自动降级为文本摘录 + 原始提取文本对照，无空白或死链 `iframe`。
- Agent 工具与 CLI 保持仅消费受控结构化文本与页码元数据，零 PDF 字节流/像素暴露风险。
