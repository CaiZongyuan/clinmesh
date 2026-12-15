# Agent Note: 极简可视化预问诊引擎、融合解剖图谱与受控 AI 注入边界

Status: implemented

## Problem

一期二维码预问诊外壳打通了零 PHI 患者通道、红旗队列置顶与医生端 7 项白名单导入，但手机端仍为自由文本占位表单（`placeholder-v1`），患者在候诊时打字门槛高、难准确描述部位与痛感性质，也无法结合科室与症状动态追问。二期升级需要同时解决四件事：

1. 用一套贴合 ClinMesh 视觉语言、且严格满足 `style-src 'self'`（零内联样式）CSP 的可视化点选组件覆盖全科室与复诊场景，避免按每个科室重复写前端页面；
2. 人体部位图谱需清晰标示左右方位、对称覆盖左右上肢（含手）与背面区域，腹部九分法热区需与解剖轮廓无缝融合，避免突兀的贴片方框；
3. 复用 ClinMesh 服务端既有的统一模型通道实现动态追问与通俗术语解释，同时确保患者端不直连模型、不泄露 PHI、不输出诊断或用药建议，并在未配模型或超时时无感降级；
4. 严格区分「未作答」与「患者明确否认」，提前交卷绝不脑补阴性症状；全链路取消预问诊自述红旗熔断与红旗插队，排队优先完全由分诊护士录入的分诊分级决定。

## Decision

在 `packages/contracts`、`apps/server`、`apps/patient-h5` 与 `apps/web` 四层以判别联合体 `kind: 'visual-v1'` 演进预问诊内容，无需新增数据库迁移且完全兼容历史 `placeholder-v1` 会话：

1. **Agent 驱动的轻量化对话与 6 类按需组件注册表（`@clinmesh/contracts/patient-channel` + `apps/patient-h5`）**：手机端由固定 5 步向导升级为轻量对话流 + 独立「实时候诊排队卡片」（展示候诊号、前方人数、预计等待与一级分诊优先态，支持收起／展开与 30 秒静默刷新）；`apps/patient-h5/src/previsit-widgets.tsx` 实现 6 类可复用通用交互组件（`body_atlas` 融合解剖图谱、`scale_slider`、`swatch_select`、`choice_cards`、`timeline_pills`、`safety_confirm`），SVG 轮廓与坐标私有收口于 `body-atlas-geometry.ts`，全部交互与适老大字（125%）样式零内联 `style`，严格满足 `style-src 'self'`。
2. **克制出题、精简中途答疑、专病包与既往史静默联动（`outpatient/domain/previsit-agent.ts` + `composition/previsit-clinical-context-adapter.ts`）**：`POST /api/patient-channel/previsit/assist` 的 `mode: 'turn'` 允许 Agent 遵循「对话为主、每轮最多 0～1 个组件、支持纯自然对话追问」动态推进，且在中途提问（`isInterjection: true`）时切换为超轻 3 字段 Schema（`PREVISIT_INTERJECT_TURN_JSON_SCHEMA`，统一记入 `previsit_intake_assist` 账本）直接回答具体问题而不污染病情摘要；服务端适配器纯数据驱动地读取已启用专病包注册表（零硬编码专病包 ID）与患者可见既往记录（严格不读 `synthetic_case_truth`），仅在服务端辅助选题并在医生端展示 `matchedDiseasePacks` 与 `agentFindings`，向未核验手机端响应剥离所有院内历史与专病包名称以守住零 PHI 回显红线。
3. **显式三态、取消红旗插队与受控 AI 安全护栏（`outpatient/domain/previsit.ts` + `previsit-service.ts`）**：`allergyStatus` / `chronicStatus` 与显式否认数组严格隔离「未问／提前提交」与「患者明确否认」，严禁脑补阴性症状；全链路取消预问诊红旗熔断、警示横幅与红旗队列置顶（队列顺序完全由分诊分级与到达时间决定，医生端诊前小结默认展开，保留库表字段零迁移兼容）；`PrevisitAiPort` 复用 `recoverableChatCompletions.completeJson`（计入 `previsit_intake_assist` 账本，默认 30 秒推理超时、最多 2 次恢复尝试）并施加扁平 strict-mode JSON Schema、禁止诊断／用药建议过滤与 5 轮控时上限，模型不可用或超时时静默回退至确定性规则引擎并诚实返回 `source: 'rules'`。
4. **外院报告与药盒附件 Zone 2 安全链路（`outpatient/infra/previsit-attachment-store.ts` + `apps/web/src/features/outpatient/previsit-summary.tsx`）**：仅开放外院报告／化验单／PDF 与药盒／处方照片上传（服务端以 `previsitUploadableAttachmentKindSchema` 拒绝 `symptom-photo` 患处／皮疹照片）；浏览器侧经 Canvas 压图去 EXIF，服务端按魔数校验后落盘至运行时目录 `previsit-attachments/`（像素与原件绝不入 SQLite、Git、日志或 LLM），下载端强制 `nosniff` 与 `CSP: sandbox`，医生接诊后可在诊前小结中按分类预览原图或新窗口查阅 PDF，并保持 7 项白名单导入与撤回不覆写医生手改。

## Alternatives considered

- **在 `apps/patient-h5` 中直接使用内联 `style={{ top }}` 对齐人体引线或进度条**：会违反 `/p/*` 的 `style-src 'self'` 严格 CSP，导致生产构建触发浏览器策略拦截，故改用静态 CSS `data-pin-id` 与 `data-progress` 选择器。
- **让患者自由上传患处／皮疹照片或将图片 Base64 存入 SQLite**：既增加敏感身体图像隐私暴露风险，也违背「像素与源文件不入 SQLite／日志／模型输入」的数据合规红线，因此仅开放外院报告／PDF 与药盒／处方照片，且原件统一落盘于受控 Zone 2 附件目录。
- **在每轮固定堆叠多个重型结构化卡片**：会让预问诊退化为千篇一律的表单、压低对话感；因此通过 `maxItems: 1` 与放行 `widgets: []` 纯对话轮次保持交互克制，仅在图谱／色卡／点选确能省去打字时按需下发单个组件。

## Consequences

- 新增专病包只需按既定格式注册到医院专病包目录即可自动被预问诊服务端上下文适配器感知，无需改动前端页面骨架或硬编码专病包 ID。
- 预问诊附件文件存放于运行时目录 `previsit-attachments/`，随测试临时目录隔离清理，且绝不污染主 SQLite 库或模型上下文。
- `PrevisitAiPort` 复用 `recoverableChatCompletions` 与 `model_usage_attempt` 账本，管理员可在设置中心统一监控与限制预问诊模型消耗。
