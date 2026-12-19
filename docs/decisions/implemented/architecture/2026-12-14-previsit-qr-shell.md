# Agent Note: Preview 门诊二维码预问诊轻外壳与七项白名单病历导入边界

Status: implemented

## Problem

在 Preview 客户演示与真实门诊候诊场景中，患者需要在挂号后、正式接诊前通过手机扫码免登录完成诊前病情填报，并由医生在接诊时快速核实与复用；同时前端预问诊内容形态后续将演进为多模态可视化 AI 追问（部位图、滑块、标签、拍照/语音），而系统必须在不耦合具体问卷形态的前提下守住以下硬边界：

1. 患者免登录页面严禁泄露院内 PHI（患者姓名、出生日期与既往病史），且一次性二维码须支持重发即作废、就诊日自动过期与接诊即锁死；
2. 手机端切换后台（如切去微信看药盒或检验单）既要遮蔽屏幕防偷窥，又不能卸载表单导致未提交内容丢失；
3. 患者诊前自述不得越权写入医生临床判断专属字段、不得脑补未问阴性症状、不得覆写医生已手改文本，且在命中高危红旗时须立即置顶分诊与医生候诊队列。

## Decision

在 `identity`、`outpatient`、独立 `apps/patient-h5` 与 `apps/web` 四层建立内容解耦的二维码预问诊轻外壳（迁移 `0136_patient-channel-session.sql` 与 `0137_previsit-intake-session.sql`）：

1. **隔离的患者一次性通道（`identity`）**：人类职工（挂号员及同科分诊护士／门诊医生）经 `POST /api/his/v1/identity/patient-channel/entries` 签发一次性 URL fragment 令牌（`/p/previsit#<token>`，配置 `CLINMESH_PATIENT_PUBLIC_ORIGIN`、`CLINMESH_PUBLIC_ORIGIN` 或 `dev:lan` 非回环可信来源时同步返回手机可扫的完整 `entryUrl`）；`POST /api/patient-channel/exchange` 一次性兑换为 `HttpOnly; SameSite=Strict` Cookie（`cm_patient`）与 `X-Patient-Page` 绑定头并记录审计，备份恢复（`db:restore`）时自动吊销历史活跃会话，`patient_channel_session` 不计入 `canonicalStateHash`。
2. **可插拔内容边界与脱敏上下文（`outpatient` + `apps/patient-h5`）**：`GET/POST /api/patient-channel/previsit` 仅向患者页下发脱敏上下文（科室名称、初／复诊标识、年龄段与性别，零姓名与零既往史）；`PrevisitApp` 负责擦除地址栏 `#token`、会话恢复、以及切后台时仅覆层隐私遮罩而不卸载 `PrevisitContent` 表单状态；`previsitContentSchema` 采用按 `kind` 区分的判别联合体，兼容 `placeholder-v1` 与 `visual-v1`。追问和提交均要求明确填写人，因此助手在会话开场用固定问题确认本人填写或家属代填，患者确认后即可「先提交，进诊室当面说」。该轮在患者页处理，避免猜测填写人或把身份回答当作主诉。
3. **四块标准产出与七项白名单导入（`apps/web`）**：预问诊提交后确定性生成四块院内消费产出——红旗预警、推荐接诊开场白、诊前小结与待补问清单，并生成受 `previsitClinicalDraftSchema` 严格限定的 7 项白名单草稿（主诉、现病史、既往史、过敏史、家族史、月经史、孕产史，均带「患者诊前自述：」标注且严禁脑补未问阴性），结构上排除体格检查、辅助检查、评估、处置与随访 5 项。命中红旗时，分诊待办队列与医生候诊队列自动置顶并高亮预警；医生点击「开始首诊」时同事务绑定会话并锁死患者端写入，顶部展示可折叠「诊前预问诊小结（待核实）」及「一键导入病历草稿／撤回导入」，导入自动跳过医生已手改或已保存草稿字段。
4. **Preview 演示开箱入口**：Preview 演示剧本③（心血管内科周明远）默认停在 `awaiting-doctor` 待首诊态，登录后即可一镜到底演示签发预问诊码、手机填报红旗置顶、开始首诊、一键导入草稿与 FH 专病早筛。

5. **按住说话与语音就绪**：手势触发后并行启动麦克风和连接。患者端把未发出的 PCM 暂存在内存中，最多 15 秒、480,000 字节，提前松手仍按顺序补发并提交。服务端验证页面会话、限制并发并等待百炼的 `task-started` 后下发 `ready`。可选的 `traceId` 与 `recordingId` 用于关联分段耗时和关闭原因，遥测排除录音和转写正文。

6. **医助消息朗读**：患者没有职工登录态，因此朗读沿用预问诊 Cookie 与页面绑定，服务端只接收文本，凭据取自已绑定的会话、工作区或服务端。与职工入口共享合成服务和全局限流，按患者会话单独计量。为避免候诊区意外播报，患者主动点按单条朗读或开启本页自动朗读后才请求合成。自动朗读仅播放已确认的医助消息，排除流式预览和图片识别摘录，进入后台后关闭。语速由客户端调整，不重复请求合成。
6. **预问诊识别**：提取检查报告和药盒时保留结构与隐私校验，兼容空白可选字段与数字结果。为了缩短时延，服务端对预问诊文本及图片使用的 `zhipu/glm-5.3-flash` 显式关闭思考，其他模型和其他业务保留各自设置。

## Alternatives considered

- 等语音服务完全就绪后再接入麦克风会丢失开头语音。有限内存缓存保留短句并限制占用，取消时释放采音资源。

- **直接复用职工 SPA 与会话体系承载患者页**：会扩大认证与前端包暴露面，也不满足 `/p/*` 独立严格 CSP 与未部署不回退职工页的隔离要求。
- **在手机端切后台时直接清空并卸载视图**：虽然隐屏简单，但真实候诊场景中患者频繁切去微信查检查单或药盒，卸载会直接丢失已录入症状，故改用遮罩保态。
- **外壳阶段直接强绑定多轮 AI 对话与复杂题库表结构**：会推迟真机扫码链路与医生端闭环验收；通过 `kind` 判别联合体与四块标准医生端产出解耦后，下一期可视化 AI 问诊组件可直接替换 `PrevisitContent` 与对应领域生成器而不改动通道和医生端导入UI。

## Consequences

- 后续接入极简可视化 AI 预问诊（6 类交互组件、动态追问与拍照／语音上传）时，只需扩展 `previsitContentSchema` 新 `kind` 与替换 `PrevisitContent`，无需改动一次性二维码通道、红旗队列置顶或医生端七项白名单导入逻辑。
- 若未来页面需在手机端回显患者姓名或院内既往病史，必须在 `PatientChannelService.exchange` 中补齐患者身份二次核验（如出生日期校验与失败锁定），当前零回显外壳不承担患者历史档案读路径。
- 本外壳路由暂以人类会话专属方式登记于 `excludedHisRoutes`；若后续允许内置临床助手只读参考诊前小结，应作为显式受审计的只读操作补入操作目录并保持「采信前不进确定性评分与临床红线」隔离。
- 面向本地/演示直访试用的可选 5 槽位内存 FIFO 试诊池（由 `CLINMESH_PREVISIT_TRIAL_ENTRY` 控制、服务端 `index.ts` 默认启用，单测运行时默认关闭）：裸访问 `/p/previsit` 无 `#token` 且无既有真实会话绑定时，前端调用 `POST /api/patient-channel/previsit/trial` 自动签发一次性入口令牌并兑换分槽位 Cookie（`cm_patient_t_1`–`cm_patient_t_5`），实现同浏览器多标签页隔离并发、F5 刷新自动生成新会话与第 6 槽覆盖最老槽位（同步清理临时附件与模型/语音内存绑定）；试诊态纯内存运行，不写 `registration`、`outpatient_case`、`patient_channel_session`、`previsit_intake_session` 或 `audit_log`，不同步至医生端 `consultation` 队列；`profile` 入参仍受 `FORBIDDEN_SCOPE_OVERRIDE_KEYS` 严格约束。
