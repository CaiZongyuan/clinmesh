# Agent Note: 极简可视化预问诊引擎、融合解剖图谱与受控 AI 注入边界

Status: implemented

## Problem

一期二维码预问诊外壳打通了零 PHI 患者通道、红旗队列置顶与医生端 7 项白名单导入，但手机端仍为自由文本占位表单（`placeholder-v1`），患者在候诊时打字门槛高、难准确描述部位与痛感性质，也无法结合科室与症状动态追问。二期升级需要同时解决四件事：

1. 用一套贴合 ClinMesh 视觉语言、且严格满足 `style-src 'self'`（零内联样式）CSP 的可视化点选组件覆盖全科室与复诊场景，避免按每个科室重复写前端页面；
2. 人体部位图谱需清晰标示左右方位、对称覆盖左右上肢（含手）与背面区域，腹部九分法热区需与解剖轮廓无缝融合，避免突兀的贴片方框；
3. 复用 ClinMesh 服务端既有的统一模型通道实现动态追问与通俗术语解释，同时确保患者端不直连模型、不泄露 PHI、不输出诊断或用药建议、不丢弃高危红旗，并在未配模型或超时时无感降级；
4. 严格区分「未作答」与「患者明确否认」，提前交卷绝不脑补阴性症状。

## Decision

在 `packages/contracts`、`apps/server`、`apps/patient-h5` 与 `apps/web` 四层以判别联合体 `kind: 'visual-v1'` 演进预问诊内容，无需新增数据库迁移且完全兼容历史 `placeholder-v1` 会话：

1. **科室配置驱动的单套可视化引擎（`@clinmesh/contracts/previsit-visual-catalog` + `apps/patient-h5`）**：`@clinmesh/contracts/previsit-visual-catalog` 仅集中维护跨前后端共享的业务词表与科室配置（心内、消化、内分泌及全科兜底的前置主诉、痛感性质、动态追问分组、红旗规则与解剖部位标识），SVG 矢量轮廓与图谱坐标私有收口于 `apps/patient-h5/src/body-atlas-geometry.ts`；前端依据 `context.visitKind` 自动切换初诊 5 步向导或 20 秒慢病复诊单屏，全部进度条、引脚纵坐标与适老大字（125%）样式通过 CSS `data-*` 选择器实现，零内联 `style`。
2. **显式三态与零脑补编排（`outpatient/domain/previsit.ts`）**：`allergyStatus`（`unanswered | none-known | reported`）、`chronicStatus`（`unanswered | none | reported`）与显式 `deniedFollowUpGroups` / `dynamicDeniedSummaries` 将「未问／提前提交」与「患者点选以上都没有」结构化隔离；提前交卷时过敏与既往史留空并进入 `pendingFollowUps`（标注 `submitted-early`），严禁写入默认阴性。
3. **复用院内模型通道的受控 AI 注入（`outpatient/domain/previsit-ai.ts` + `POST /api/patient-channel/previsit/assist`）**：在 `runtime.ts` 将已有 `recoverableChatCompletions.completeJson`（计入用量账本特性 `previsit_intake_assist`）经 `PrevisitAiPort` 注入 `PrevisitService`。患者端不接触密钥与院内档案，请求仅发送脱敏科室／年龄段／性别与已选症状；服务端施加默认 2.5 秒超时、`validate` Schema 质量门与「禁止诊断与用药建议」正则安全护栏，且强制保留规则红旗排查组；未配模型、超时或输出不合规时静默回退至确定性规则引擎并诚实返回 `source: 'rules'`。
4. **医生端结构化小结（`apps/web/src/features/outpatient/previsit-summary.tsx`）**：针对 `visual-v1` 将部位、程度与时程、肯定追问、明确否认项、过敏／慢病／院前用药与补充说明渲染为临床分栏卡片，杜绝原始 JSON 暴露，并保持 7 项白名单导入与撤回不覆写医生手改。

## Alternatives considered

- **在 `apps/patient-h5` 中直接使用内联 `style={{ top }}` 对齐人体引线或进度条**：会违反 `/p/*` 的 `style-src 'self'` 严格 CSP，导致生产构建触发浏览器策略拦截，故改用静态 CSS `data-pin-id` 与 `data-progress` 选择器。
- **让大模型直接主导全部 5 步自由聊天并生成整份病历草稿**：易超时、拉长候诊耗时且存在脑补阴性或越权给诊断的风险；将模型限定在「第 4 步结构化追问卡片生成 + 通俗术语插话解答」两个受控环节，并用确定性代码把守红旗与 7 项病历白名单，兼顾速度、体验与临床安全。
- **为 `visual-v1` 新增多张 SQLite 拆分表**：现有 `previsit_intake_session.content_json` 与判别联合体已支持平滑演进，避免不必要的迁移与回归面。

## Consequences

- 新增或调整科室预问诊题库只需扩展 `@clinmesh/contracts/previsit-visual-catalog` 配置，无需改动 `apps/patient-h5` 页面骨架或医生端导入组件。
- 后续（二期 B）补齐手机端拍照／PDF 上传（服务端去隐私剥离 EXIF、原件走受控 Blob 存储而非入库 SQLite）与百炼实时语音代理时，可直接复用既有 `attachments` 槽位与 `visual-v1` 契约。
- `PrevisitAiPort` 复用 `recoverableChatCompletions` 与 `model_usage_attempt` 账本，管理员可在设置中心统一监控与限制预问诊模型消耗。
